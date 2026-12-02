"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { PublicMusicDTO, PublicSongRequestDTO, TvTrackDTO } from "@/lib/domain/types";
import { formatDuration, parseYoutubeLink, thumbnailUrl } from "@/lib/domain/youtube";
import { SongsApiError, songsApi } from "@/lib/site/songs-api";
import {
  addStored,
  isRequested,
  looksLikeLink,
  readStored,
  sortByStored,
  statusLabel,
  statusTone,
  writeStored,
  type StatusTone,
  type StoredRequest,
} from "@/lib/site/song-requests";
import { copy } from "./copy";

const c = copy.songs;
const POLL_MS = 20_000;

function messageOf(e: unknown): string {
  return e instanceof SongsApiError ? e.message : "Something went wrong. Try again.";
}

/* ---- Presentation ------------------------------------------------------- */

export interface SongSectionViewProps {
  /** h1 on the songs page, h2 under a table's clock. */
  headingAs: "h1" | "h2";
  /** null until the first answer. */
  music: PublicMusicDTO | null;
  loadError: string | null;
  query: string;
  busy: "search" | "request" | null;
  /** videoId of the request in flight. */
  pending: string | null;
  results: { q: string; tracks: TvTrackDTO[] } | null;
  requests: PublicSongRequestDTO[];
  error: string | null;
  notice: string | null;
  onQuery: (q: string) => void;
  onSubmit: () => void;
  onRequestTrack: (t: TvTrackDTO) => void;
  onRetry: () => void;
}

const toneClass: Record<StatusTone, string> = {
  wait: "bg-warn/15 text-warn",
  queued: "bg-info/15 text-info",
  now: "bg-brand/20 text-brand",
  done: "bg-success/20 text-chalk/80",
  off: "bg-line/60 text-muted",
};

function Thumb({ videoId, className = "" }: { videoId: string; className?: string }) {
  return (
    // A plain <img>: these are YouTube's own stills, already small, and next/image would need to
    // proxy them for no gain.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={thumbnailUrl(videoId)}
      alt=""
      width={320}
      height={180}
      loading="lazy"
      decoding="async"
      className={`aspect-video shrink-0 rounded-lg bg-surface-2 object-cover ${className}`}
    />
  );
}

function RequestButton({ state, onClick, label }: { state: "idle" | "sending" | "sent"; onClick: () => void; label: string }) {
  if (state === "sent") {
    return (
      <span className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border-2 border-success px-4 text-base font-bold text-chalk">
        <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 text-success" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="m4 10.5 4 4 8-9" />
        </svg>
        {c.sent}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={state === "sending"}
      className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-brand px-4 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark disabled:opacity-60"
    >
      {state === "sending" ? `${c.sending}…` : label}
    </button>
  );
}

export function SongSectionView(p: SongSectionViewProps) {
  const inputId = useId();
  const hintId = useId();
  const Heading = p.headingAs;
  const linkOnly = p.music !== null && !p.music.searchEnabled;
  const open = p.music?.requestsOpen ?? false;
  const trimmed = p.query.trim();
  const link = trimmed ? parseYoutubeLink(trimmed) : null;
  const direct = link?.videoId ?? null;
  const canSubmit = p.busy === null && (direct !== null || trimmed.length >= 2);
  const headingSize = p.headingAs === "h1" ? "text-[clamp(3rem,13vw,6rem)]" : "text-[clamp(2.25rem,9vw,3.5rem)]";

  return (
    <section aria-labelledby={`${inputId}-h`} className="space-y-7">
      <div>
        <Heading id={`${inputId}-h`} className={`display text-chalk ${headingSize}`}>
          {c.heading}
        </Heading>
        <div className="chalk-rule mt-5" />
      </div>

      {p.music?.nowPlaying ? (
        <div className="flex items-center gap-3 rounded-xl border-2 border-line bg-surface p-4">
          <span aria-hidden="true" className="relative flex size-3 shrink-0">
            <span className="absolute inline-flex size-full rounded-full bg-brand opacity-60 motion-safe:animate-ping" />
            <span className="relative inline-flex size-3 rounded-full bg-brand" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold uppercase tracking-[0.14em] text-brand">{c.nowPlaying}</p>
            <p className="mt-0.5 truncate text-lg font-semibold text-chalk">{p.music.nowPlaying.title}</p>
            {p.music.nowPlaying.channel ? <p className="truncate text-base text-muted">{p.music.nowPlaying.channel}</p> : null}
          </div>
        </div>
      ) : null}

      {p.music === null && p.loadError ? (
        <div role="alert" className="rounded-xl border-2 border-danger/60 bg-danger/10 p-4">
          <p className="text-base text-danger-text">{p.loadError}</p>
          <button type="button" onClick={p.onRetry} className="mt-3 inline-flex min-h-11 items-center rounded-lg border-2 border-chalk/25 px-5 text-base font-bold text-chalk hover:border-brand">
            {c.loadFailedRetry}
          </button>
        </div>
      ) : null}

      {p.music !== null && !open ? <p className="text-xl leading-relaxed text-muted">{c.closed}</p> : null}

      {p.music !== null && open ? (
        <div>
          <form
            onSubmit={(ev) => {
              ev.preventDefault();
              if (canSubmit) p.onSubmit();
            }}
            noValidate
          >
            <label htmlFor={inputId} className="block text-base font-semibold text-chalk">
              {c.label}
            </label>
            <div className="mt-2 flex gap-2">
              <input
                id={inputId}
                type="text"
                inputMode="search"
                enterKeyHint={direct || linkOnly ? "send" : "search"}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={300}
                value={p.query}
                onChange={(ev) => p.onQuery(ev.target.value)}
                placeholder={linkOnly ? c.placeholderLinkOnly : c.placeholder}
                aria-describedby={linkOnly ? hintId : undefined}
                className="min-h-14 min-w-0 flex-1 rounded-xl border-2 border-line bg-bg px-4 text-lg text-chalk transition-colors placeholder:text-muted/70 focus:border-brand"
              />
              <button
                type="submit"
                disabled={!canSubmit}
                className="inline-flex min-h-14 min-w-[6.25rem] items-center justify-center rounded-xl bg-brand px-5 text-lg font-bold text-on-brand transition-colors hover:bg-brand-dark disabled:opacity-50"
              >
                {p.busy === "search" ? `${c.searching}…` : p.busy === "request" ? `${c.sending}…` : direct || linkOnly ? c.request : c.search}
              </button>
            </div>
            {linkOnly ? (
              <p id={hintId} className="mt-2 text-base text-muted">
                {c.linkOnlyHint}
              </p>
            ) : null}
          </form>

          {direct ? (
            <div className="mt-4 flex items-center gap-3 rounded-xl border-2 border-line bg-surface p-3">
              <Thumb videoId={direct} className="w-24" />
              <p className="text-base font-semibold text-chalk">{c.yourLink}</p>
            </div>
          ) : null}

          <div aria-live="polite" className="mt-3 empty:hidden">
            {p.error ? (
              <p role="alert" className="rounded-xl border-2 border-danger/60 bg-danger/10 px-4 py-3 text-base text-danger-text">
                {p.error}
              </p>
            ) : p.notice ? (
              <p className="px-1 text-base font-semibold text-success">{p.notice}</p>
            ) : null}
          </div>

          {p.results ? (
            p.results.tracks.length === 0 ? (
              <p className="mt-6 text-lg text-muted">{c.noResults}</p>
            ) : (
              <div className="mt-6">
                <h3 className="sr-only">{c.results}</h3>
                <ul className="space-y-3">
                  {p.results.tracks.map((t) => {
                    const state = p.pending === t.videoId ? "sending" : isRequested(p.requests, t.videoId) ? "sent" : "idle";
                    return (
                      <li key={t.videoId} className="flex gap-3 rounded-xl border-2 border-line bg-surface p-3">
                        <Thumb videoId={t.videoId} className="w-24 self-start sm:w-32" />
                        <div className="min-w-0 flex-1">
                          <p className="line-clamp-2 text-base font-semibold leading-snug text-chalk">{t.title}</p>
                          <p className="mt-1 truncate text-sm text-muted">
                            {[t.channel, t.durationS !== null ? formatDuration(t.durationS) : null].filter(Boolean).join(" · ")}
                          </p>
                          <div className="mt-3">
                            <RequestButton state={state} label={c.request} onClick={() => p.onRequestTrack(t)} />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )
          ) : null}
        </div>
      ) : null}

      {p.requests.length > 0 ? (
        <div>
          <h3 className="text-sm font-semibold uppercase tracking-[0.14em] text-muted">{c.yourRequests}</h3>
          <ul className="mt-3 space-y-2">
            {p.requests.map((r) => (
              <li key={r.id} className="flex items-center gap-3 rounded-xl bg-surface p-3">
                <Thumb videoId={r.videoId} className="w-16" />
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-base font-semibold leading-snug text-chalk">{r.title}</p>
                  <p className={`mt-1 inline-block rounded-full px-2.5 py-0.5 text-sm font-semibold ${toneClass[statusTone(r.status)]}`}>
                    {statusLabel(r.status, r.ahead)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/* ---- The working section ----------------------------------------------- */

/**
 * The song request section, shared by the table page and the songs page. `table`: the table's token
 * when it sits under a table's clock, so the request is tied to that table.
 */
export function SongSection({ table = null, headingAs = "h2" }: { table?: string | null; headingAs?: "h1" | "h2" }) {
  const [music, setMusic] = useState<PublicMusicDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [requests, setRequests] = useState<PublicSongRequestDTO[]>([]);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<"search" | "request" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [results, setResults] = useState<{ q: string; tracks: TvTrackDTO[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // The ids this phone has sent. Kept in a ref and read from storage on first use, so nothing here
  // touches localStorage while the page is being built.
  const stored = useRef<StoredRequest[] | null>(null);
  const getStored = useCallback((): StoredRequest[] => {
    if (stored.current === null) stored.current = readStored(window.localStorage, Date.now());
    return stored.current;
  }, []);
  const requestsRef = useRef<PublicSongRequestDTO[]>([]);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const ids = getStored().map((r) => r.id);
      const data = await songsApi.songs(ids);
      if (!alive.current) return;
      setMusic(data.music);
      setLoadError(null);
      const next = sortByStored(data.requests, getStored());
      requestsRef.current = next;
      setRequests(next);
    } catch (e) {
      // Later polls fail quietly (the last answer stays up); only a first load that never worked says so.
      if (alive.current) setLoadError(messageOf(e));
    }
  }, [getStored]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const send = useCallback(
    async (videoId: string, durationS: number | null, fromLink: boolean) => {
      setError(null);
      setNotice(null);
      setBusy("request");
      setPending(videoId);
      try {
        const { request } = await songsApi.request({ link: videoId, durationS, table });
        if (!alive.current) return;
        const list = addStored(getStored(), request.id, Date.now());
        stored.current = list;
        writeStored(window.localStorage, list);
        const next = sortByStored([request, ...requestsRef.current.filter((r) => r.id !== request.id)], list);
        requestsRef.current = next;
        setRequests(next);
        setNotice(copy.songs.sentNotice);
        if (fromLink) {
          setQuery("");
          setResults(null);
        }
      } catch (e) {
        if (alive.current) setError(messageOf(e));
      } finally {
        if (alive.current) {
          setBusy(null);
          setPending(null);
        }
      }
    },
    [getStored, table],
  );

  const onSubmit = useCallback(async () => {
    const q = query.trim();
    setError(null);
    setNotice(null);
    const link = parseYoutubeLink(q);
    if (link?.videoId) {
      await send(link.videoId, null, true);
      return;
    }
    if (link) return setError(copy.songs.playlistOnly);
    if (looksLikeLink(q)) return setError(copy.songs.notYoutube);
    if (music && !music.searchEnabled) return setError(copy.songs.searchOff);
    setBusy("search");
    try {
      const { results: tracks } = await songsApi.search(q);
      if (alive.current) setResults({ q, tracks });
    } catch (e) {
      if (alive.current) setError(messageOf(e));
    } finally {
      if (alive.current) setBusy(null);
    }
  }, [query, music, send]);

  return (
    <SongSectionView
      headingAs={headingAs}
      music={music}
      loadError={loadError}
      query={query}
      busy={busy}
      pending={pending}
      results={results}
      requests={requests}
      error={error}
      notice={notice}
      onQuery={(q) => {
        setQuery(q);
        setError(null);
        setNotice(null);
      }}
      onSubmit={() => void onSubmit()}
      onRequestTrack={(t) => void send(t.videoId, t.durationS, false)}
      onRetry={() => void refresh()}
    />
  );
}
