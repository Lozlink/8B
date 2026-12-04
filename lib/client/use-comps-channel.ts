"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@supabase/supabase-js";

/** Never react to pings more often than this: a burst of changes becomes one refetch. */
const MIN_GAP_MS = 500;

/**
 * Supabase Realtime's "comps" channel: a "changed" ping, with no data, whenever a comp, its players,
 * matches, holds or prizes change, or an entry-fee sale changes status. Modelled on useTvChannel.
 *
 * Calls `onChange` (debounced) on each ping and once each time the channel (re)connects, to catch
 * up. Returns whether the channel is up. Missing Supabase settings just mean it never comes up.
 */
export function useCompsChannel(onChange: () => void): boolean {
  const [up, setUp] = useState(false);
  const cb = useRef(onChange);
  useEffect(() => {
    cb.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key || !/^https?:\/\//.test(url)) {
      console.warn("[realtime] comps channel skipped: Supabase URL/key missing. Polling instead.");
      return;
    }
    let sb: ReturnType<typeof createClient>;
    try {
      sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    } catch (e) {
      console.warn("[realtime] comps channel disabled:", e instanceof Error ? e.message : e);
      return;
    }
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        last = Date.now();
        cb.current();
      }, Math.max(100, MIN_GAP_MS - (Date.now() - last)));
    };
    const channel = sb
      .channel("comps")
      .on("broadcast", { event: "changed" }, fire)
      .subscribe((status) => {
        const isUp = status === "SUBSCRIBED";
        setUp(isUp);
        if (isUp) fire();
      });
    return () => {
      clearTimeout(timer);
      setUp(false);
      void sb.removeChannel(channel);
    };
  }, []);

  return up;
}
