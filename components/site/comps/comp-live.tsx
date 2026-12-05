"use client";

import { useEffect, useRef, useState } from "react";
import type { PublicCompDTO } from "@/lib/domain/types";
import { REFRESH_MS, msUntilRefresh, shouldRefresh } from "@/lib/site/comps";
import { CompsApiError, compsApi } from "@/lib/site/comps-api";
import { CompView } from "./comp-view";

/**
 * A comp's page, kept fresh: every 20 s while it's running, and from an hour before a comp that
 * hasn't been drawn is due (so the draw turns up on a page left open since the afternoon). Only
 * while the tab is showing; stops by itself once the comp is over or taken off the site. Nothing
 * here moves the page: a refresh only replaces what's in it.
 */
export function CompLive({ initial }: { initial: PublicCompDTO }) {
  const [comp, setComp] = useState(initial);
  // The start time whose refresh window has opened. Keyed by it, so a comp moved to a later start
  // waits again instead of refreshing all day.
  const [openFor, setOpenFor] = useState<string | null>(() => (shouldRefresh(initial) ? initial.startsAt : null));
  // The server's clock minus this phone's, and when the newest answer arrived (this phone's clock).
  // Times are worked out on the server's clock: a phone set to the wrong time doesn't matter.
  const offset = useRef(0);
  const receivedAt = useRef(0);
  const { id, status, startsAt, serverNow } = comp;
  const live = status === "running" || (status === "scheduled" && openFor === startsAt);

  useEffect(() => {
    receivedAt.current = Date.now();
    offset.current = Date.parse(serverNow) - receivedAt.current;
  }, [serverNow]);

  // Not drawn and more than an hour off: one timer for when the window opens. A tab coming back
  // to the front checks again with the time now (timers in a background tab run late or not at all).
  useEffect(() => {
    if (status !== "scheduled" || openFor === startsAt) return;
    let timer: number | undefined;
    const due = () => msUntilRefresh({ status, startsAt }, Date.now() + offset.current);
    const arm = () => {
      window.clearTimeout(timer);
      const wait = due();
      if (wait === null) return;
      timer = window.setTimeout(() => (due() === 0 ? setOpenFor(startsAt) : arm()), wait);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") arm();
    };
    arm();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, startsAt, openFor]);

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

    if (document.visibilityState === "visible") {
      start();
      // The window has just opened on a page that's been sitting there: don't wait 20 s for the first look.
      if (Date.now() - receivedAt.current > REFRESH_MS) void refresh();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [id, live]);

  return <CompView comp={comp} />;
}
