"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { CompDTO, CompSummaryDTO } from "@/lib/domain/types";
import { ApiError, api } from "./api";
import { authRedirect, errorMessage } from "./errors";
import { useFloor } from "./floor-context";
import { useCompsChannel } from "./use-comps-channel";
import { useLoad } from "./use-load";

/** The fallback poll. Realtime pings and the floor changing refetch sooner. */
const POLL_MS = 20_000;

interface Live<T> {
  /** null until the first answer. */
  data: T | null;
  /** The last fetch failed (what's shown may be behind). */
  error: string | null;
  /** The server said there's no such thing. */
  notFound: boolean;
  refresh: () => Promise<void>;
  /** Show what a POST answered with (every comp POST returns the fresh CompDTO). */
  accept: (dto: T) => void;
}

/**
 * Keeps one server read live on this screen: on a "comps" ping, when the floor changes (holds and
 * matches going on and off tables ping the floor), when the iPad wakes, and every 20 s. Every
 * answer gets a number when it's asked for (fetches) or arrives (POST answers); only a higher
 * number than the one shown replaces it, so a slow fetch can't undo a newer action.
 */
function useLive<T>(fetcher: () => Promise<T>): Live<T> {
  const router = useRouter();
  const { version } = useFloor();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const counter = useRef(0);
  const shown = useRef(0);

  const show = useCallback((n: number, dto: T) => {
    if (n <= shown.current) return;
    shown.current = n;
    setData(dto);
    setError(null);
    setNotFound(false);
  }, []);

  const refresh = useCallback(async () => {
    const n = ++counter.current;
    try {
      show(n, await fetcher());
    } catch (e) {
      if (n < shown.current) return;
      const dest = authRedirect(e);
      if (dest) router.replace(dest);
      else if (e instanceof ApiError && e.status === 404) setNotFound(true);
      else setError(errorMessage(e));
    }
  }, [fetcher, show, router]);

  const accept = useCallback((dto: T) => show(++counter.current, dto), [show]);

  useCompsChannel(refresh);

  useLoad(refresh, version);

  useEffect(() => {
    const id = setInterval(() => void refresh(), POLL_MS);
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
  }, [refresh]);

  return { data, error, notFound, refresh, accept };
}

/** One comp, kept live. */
export function useComp(id: string): Live<CompDTO> {
  const fetcher = useCallback(() => api.comp(id), [id]);
  return useLive(fetcher);
}

/** The comps list, kept live. */
export function useCompList(): Live<CompSummaryDTO[]> {
  const fetcher = useCallback(async () => (await api.comps()).comps, []);
  return useLive(fetcher);
}
