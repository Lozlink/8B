"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { useTvChannel } from "./use-tv-channel";
import type { TvDTO } from "@/lib/domain/types";

const POLL_DOWN_MS = 5_000;
const POLL_UP_MS = 20_000;

export interface MusicContextValue {
  /** null until the first answer (or while the server can't be reached at first). */
  tv: TvDTO | null;
  /** Ask the server now. An answer older than one already shown is dropped. */
  refresh: () => Promise<void>;
  /** Show the TvDTO a POST answered with (every /api/tv POST returns the fresh state). */
  accept: (dto: TvDTO) => void;
  /** Add to Date.now() to get the server's clock (from the last answer's `serverNow`). */
  clockOffsetMs: number;
  /** Realtime pings are arriving; otherwise this polls every 5 s. */
  realtimeUp: boolean;
}

const MusicContext = createContext<MusicContextValue | null>(null);

/**
 * The music state for every staff screen on this iPad: one fetcher shared by the mini player and
 * the Music screen. Realtime "tv" pings refetch; polling covers a dead channel. Errors keep the last
 * state shown (the floor's own connection handling already tells staff when the server is away).
 */
export function MusicProvider({ children }: { children: ReactNode }) {
  const [tv, setTv] = useState<TvDTO | null>(null);
  const [clockOffsetMs, setOffset] = useState(0);
  // Every answer gets a number when it's asked for (fetches) or arrives (POST answers). Only a higher
  // number than the last one shown replaces it, so a slow fetch can't undo a newer action.
  const counter = useRef(0);
  const shown = useRef(0);

  const show = useCallback((n: number, dto: TvDTO) => {
    if (n <= shown.current) return;
    shown.current = n;
    setTv(dto);
    const server = Date.parse(dto.serverNow);
    if (Number.isFinite(server)) setOffset(server - Date.now());
  }, []);

  const refresh = useCallback(async () => {
    const n = ++counter.current;
    try {
      show(n, await api.tv());
    } catch {
      // keep what's shown
    }
  }, [show]);

  const accept = useCallback((dto: TvDTO) => show(++counter.current, dto), [show]);

  const realtimeUp = useTvChannel(refresh);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), realtimeUp ? POLL_UP_MS : POLL_DOWN_MS);
    const wake = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, [refresh, realtimeUp]);

  const value = useMemo<MusicContextValue>(
    () => ({ tv, refresh, accept, clockOffsetMs, realtimeUp }),
    [tv, refresh, accept, clockOffsetMs, realtimeUp],
  );
  return <MusicContext.Provider value={value}>{children}</MusicContext.Provider>;
}

export function useMusic(): MusicContextValue {
  const v = useContext(MusicContext);
  if (!v) throw new Error("useMusic must be used inside MusicProvider (the staff app shell).");
  return v;
}
