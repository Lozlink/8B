"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "@/lib/client/api";
import { useFloor } from "@/lib/client/floor-context";
import { useMusic } from "@/lib/client/music-context";
import { isNativeShell, subscribeNativeShell } from "@/lib/client/native-shell";
import { useAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { thumbnailUrl } from "@/lib/domain/youtube";
import { PlayerController } from "./player-controller";

/** Bar height, and the spacer under the page so it never covers content. */
const BAR = "h-[4.5rem]";

/**
 * The music bar along the bottom of every staff screen. On the iPad chosen to play it holds the one
 * YouTube player (live video, small); on the others it's a remote with a thumbnail. It sits below
 * sheets (z-40/50), toasts (z-60) and the offline cover (z-70).
 */
export function MiniPlayer() {
  const { tv } = useMusic();
  const { me } = useFloor();
  if (!tv || !me) return null;
  if (tv.player.deviceId === me.device.id) return <HostBar tv={tv} deviceId={me.device.id} />;
  if (tv.player.deviceId && tv.mode !== "idle") return <RemoteBar tv={tv} />;
  return null;
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <>
      <div aria-hidden className={`${BAR} shrink-0 pb-[env(safe-area-inset-bottom)] print:hidden`} />
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-[35] px-3 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] print:hidden">
        <div
          className={`pointer-events-auto mx-auto flex max-w-3xl items-center gap-3 rounded-2xl border border-line bg-surface/80 p-1.5 pr-2 shadow-lg shadow-black/40 backdrop-blur-xl ${BAR} max-h-[4.5rem]`}
        >
          {children}
        </div>
      </div>
    </>
  );
}

function nowTitle(tv: TvDTO): string {
  return tv.now?.title ?? (tv.mode === "idle" ? "Nothing playing" : "Playing");
}

function Controls({ tv }: { tv: TvDTO }) {
  const { accept } = useMusic();
  // Errors show as a toast, like every other button in the app; the floor needn't refresh.
  const { run: act, pending: busy } = useAction();
  const run = async (fn: () => Promise<TvDTO>) => {
    const dto = await act(fn, { refetch: false });
    if (dto) accept(dto);
  };
  const idle = tv.mode === "idle";
  return (
    <div className="flex shrink-0 items-center">
      <button
        type="button"
        aria-label={tv.paused ? "Play" : "Pause"}
        disabled={busy || idle}
        onClick={() => void run(() => api.tvPause(!tv.paused))}
        className="flex size-12 items-center justify-center rounded-full text-chalk active:bg-surface-2 disabled:opacity-40"
      >
        <svg viewBox="0 0 24 24" className="size-7" fill="currentColor" aria-hidden>
          {tv.paused ? <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" /> : <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />}
        </svg>
      </button>
      <button
        type="button"
        aria-label="Skip"
        disabled={busy || idle}
        onClick={() => void run(() => api.tvSkip())}
        className="flex size-12 items-center justify-center rounded-full text-chalk active:bg-surface-2 disabled:opacity-40"
      >
        <svg viewBox="0 0 24 24" className="size-7" fill="currentColor" aria-hidden>
          <path d="M5 5.6v12.8a1 1 0 0 0 1.55.83l9-6.4a1 1 0 0 0 0-1.66l-9-6.4A1 1 0 0 0 5 5.6ZM17.5 5h2v14h-2z" />
        </svg>
      </button>
    </div>
  );
}

function Text({ title, subtitle, warn }: { title: string; subtitle: string; warn?: boolean }) {
  return (
    <Link href="/music" className="flex min-h-12 min-w-0 flex-1 flex-col justify-center">
      <span className="truncate text-sm font-semibold text-chalk">{title}</span>
      <span className={`truncate text-xs ${warn ? "text-warn" : "text-muted"}`}>{subtitle}</span>
    </Link>
  );
}

/** This iPad plays. The player lives in the box on the left. */
function HostBar({ tv, deviceId }: { tv: TvDTO; deviceId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const ctl = useRef<PlayerController | null>(null);
  const [tapNeeded, setTapNeeded] = useState(false);
  // The iPad app starts the music by itself; only Safari (or a home-screen web app) needs the tap.
  const native = useSyncExternalStore(subscribeNativeShell, () => isNativeShell(), () => false);
  const big = tapNeeded && !native;

  // One player for as long as this iPad is the one chosen.
  useEffect(() => {
    if (!host.current) return;
    const c = new PlayerController({ tapNeeded: setTapNeeded }, deviceId);
    ctl.current = c;
    c.activate(host.current);
    return () => {
      c.dispose();
      ctl.current = null;
    };
  }, [deviceId]);

  // Staff changes (and realtime pings) reach the player through the shared music state.
  useEffect(() => {
    void ctl.current?.refetch();
  }, [tv]);

  const subtitle = tapNeeded ? "Tap the video to start the music" : tv.mode === "idle" ? "Add music from the Music screen" : (tv.now?.channel ?? "Playing here");
  return (
    <Frame>
      {/*
        Nothing may sit over the iframe: iOS only starts playback from a tap on the player itself.
        When that tap is needed (Safari, after a reload), the video grows into a card above the bar
        so it's easy to hit. Only this box's size and position change: moving the iframe to another
        parent would reload it and restart the track. The slot keeps the bar's layout meanwhile.
      */}
      <div className="relative aspect-video h-full shrink-0">
        <div
          className={`absolute left-0 overflow-hidden rounded-xl bg-black transition-[width,height,bottom] duration-200 motion-reduce:transition-none ${
            big ? "bottom-[calc(100%+0.75rem)] h-[180px] w-[320px] shadow-2xl shadow-black/60 ring-2 ring-warn" : "bottom-0 h-full w-full"
          }`}
        >
          <div ref={host} className="absolute inset-0 [&_iframe]:size-full" />
        </div>
        {big ? (
          <p className="pointer-events-none absolute bottom-[calc(100%+0.75rem+180px+0.5rem)] left-0 w-[320px] rounded-lg bg-surface/90 px-3 py-1.5 text-center text-sm font-semibold text-warn shadow-lg backdrop-blur">
            Tap the video to start the music
          </p>
        ) : null}
      </div>
      <Text title={nowTitle(tv)} subtitle={subtitle} warn={tapNeeded} />
      <Controls tv={tv} />
    </Frame>
  );
}

/** Another iPad plays; this one is a remote. */
function RemoteBar({ tv }: { tv: TvDTO }) {
  const label = tv.player.deviceLabel ?? "the player";
  const subtitle = tv.player.online ? `On ${label}` : `${label} isn't playing. Open the app on it`;
  return (
    <Frame>
      <div className="relative aspect-video h-full shrink-0 overflow-hidden rounded-xl bg-surface-2">
        {tv.now ? (
          // eslint-disable-next-line @next/next/no-img-element -- a tiny remote YouTube still; no need for the image resizer
          <img src={thumbnailUrl(tv.now.videoId)} alt="" className="size-full object-cover" />
        ) : null}
      </div>
      <Text title={nowTitle(tv)} subtitle={subtitle} warn={!tv.player.online} />
      <Controls tv={tv} />
    </Frame>
  );
}
