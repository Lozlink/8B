"use client";

import { useEffect, useState } from "react";
import type { PublicCompDTO } from "@/lib/domain/types";
import { REFRESH_MS, shouldRefresh } from "@/lib/site/comps";
import { CompsApiError, compsApi } from "@/lib/site/comps-api";
import { CompView } from "./comp-view";

/**
 * A comp's page, kept fresh: every 20 s while it's running (and from an hour before a comp that
 * hasn't been drawn is due), only while the tab is showing. Stops by itself once the comp is over.
 */
export function CompLive({ initial }: { initial: PublicCompDTO }) {
  const [comp, setComp] = useState(initial);
  const id = comp.id;
  const live = shouldRefresh(comp);

  useEffect(() => {
    if (!live) return;
    let alive = true;
    let gone = false;
    let timer: number | undefined;

    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const refresh = async () => {
      try {
        const next = await compsApi.comp(id);
        if (alive) setComp(next);
      } catch (e) {
        // A missed refresh leaves the last draw on screen. A comp taken off the site stops refreshing.
        if (e instanceof CompsApiError && e.status === 404) {
          gone = true;
          stop();
        }
      }
    };
    const start = () => {
      if (!gone && timer === undefined) timer = window.setInterval(() => void refresh(), REFRESH_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return stop();
      if (gone) return;
      void refresh();
      start();
    };

    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [id, live]);

  return <CompView comp={comp} />;
}
