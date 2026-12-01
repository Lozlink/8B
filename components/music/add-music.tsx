"use client";

import { useMemo, useState, type FormEvent } from "react";
import { LinkField } from "@/components/music/link-field";
import { TrackThumb } from "@/components/music/track-thumb";
import { Button, Notice, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { queuedIds } from "@/lib/client/music-view";
import { useAction, useKeyedAction } from "@/lib/client/use-action";
import type { TvDTO, TvTrackDTO } from "@/lib/domain/types";
import { formatDuration } from "@/lib/domain/youtube";

export function AddMusic({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<TvTrackDTO[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const { run: runSearch, pending: searching } = useAction();
  const { run: runAdd, busy } = useKeyedAction();
  const { run: runLink, pending: linkPending } = useAction();
  const queued = useMemo(() => queuedIds(tv.queue), [tv.queue]);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const term = q.trim();
    if (!term) return;
    setSearchError(null);
    const r = await runSearch(() => api.tvSearch(term), { refetch: false, inline: setSearchError });
    if (r) setResults(r.results);
  };

  const add = (t: TvTrackDTO) =>
    void runAdd(t.videoId, () => api.tvAdd(t.videoId, t.durationS), { refetch: false }).then((r) => r && onTv(r));

  const viaLink = async (fn: () => Promise<TvDTO>): Promise<boolean> => {
    const r = await runLink(fn, { refetch: false });
    if (r) onTv(r);
    return Boolean(r);
  };

  return (
    <section aria-labelledby="add-h" className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4">
      <h2 id="add-h" className="text-xl font-bold">
        Add music
      </h2>

      {tv.searchEnabled ? (
        <div className="flex flex-col gap-3">
          <form onSubmit={(e) => void search(e)} className="flex gap-3" role="search">
            <input
              type="search"
              enterKeyHint="search"
              aria-label="Search YouTube"
              placeholder="Search YouTube"
              className={inputClass}
              value={q}
              maxLength={120}
              onChange={(e) => setQ(e.target.value)}
            />
            <Button type="submit" variant="primary" disabled={searching || !q.trim()}>
              {searching ? "Searching…" : "Search"}
            </Button>
          </form>
          {searchError ? <Notice tone="warn">{searchError}</Notice> : null}
          {results && results.length === 0 && !searchError ? (
            <p className="text-base text-muted">No results.</p>
          ) : null}
          {results && results.length > 0 ? (
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
              {results.map((t) => {
                const isQueued = queued.has(t.videoId);
                return (
                  <li key={t.videoId} className="flex flex-col gap-2 rounded-xl border border-line bg-bg p-2">
                    <TrackThumb videoId={t.videoId} className="w-full" />
                    <div className="min-w-0 px-1">
                      <p className="line-clamp-2 text-base font-semibold leading-snug">{t.title}</p>
                      <p className="truncate text-sm text-muted">
                        {t.channel ?? "YouTube"}
                        {t.durationS ? ` · ${formatDuration(t.durationS)}` : ""}
                      </p>
                    </div>
                    <Button
                      variant={isQueued ? "secondary" : "primary"}
                      disabled={isQueued || busy(t.videoId)}
                      onClick={() => add(t)}
                    >
                      {isQueued ? "Queued" : "Add"}
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted">Search isn&apos;t set up. Copy links from the YouTube app.</p>
      )}

      <LinkField
        label="Paste a YouTube link"
        mode="add"
        busy={linkPending}
        onQueue={(link) => viaLink(() => api.tvAdd(link))}
        onHouse={(link) => viaLink(() => api.tvHouse(link))}
      />
    </section>
  );
}
