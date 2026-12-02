"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isPublicToken } from "@/lib/site/qr";
import { SongsApiError, songsApi } from "@/lib/site/songs-api";
import { Container } from "../container";
import { SongSection } from "./song-section";
import { TableView, type TableLoad } from "./table-view";

const POLL_MS = 30_000;

/** /t/<token>: this table's time and amount, with song requests underneath. */
export function TablePage({ token }: { token: string }) {
  const valid = isPublicToken(token);
  const [load, setLoad] = useState<TableLoad>(valid ? { kind: "loading" } : { kind: "missing" });
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    if (!valid) return;
    try {
      const data = await songsApi.table(token);
      if (alive.current) setLoad({ kind: "ready", data, receivedAt: Date.now() });
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof SongsApiError && e.status === 404) return setLoad({ kind: "missing" });
      // A hiccup after the first answer leaves the last one on screen.
      setLoad((prev) => (prev.kind === "ready" ? prev : { kind: "error", message: e instanceof SongsApiError ? e.message : "Something went wrong. Try again." }));
    }
  }, [token, valid]);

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

  return (
    <Container className="pb-20 pt-6 sm:pb-28 sm:pt-12">
      <div className="mx-auto max-w-xl space-y-14">
        <TableView load={load.kind === "error" ? { ...load, onRetry: () => void refresh() } : load} />
        {load.kind === "missing" ? null : <SongSection table={token} headingAs="h2" />}
      </div>
    </Container>
  );
}

/** What shows while the token is being read from the address. */
export function TablePageFallback() {
  return (
    <Container className="pb-20 pt-6 sm:pb-28 sm:pt-12">
      <div className="mx-auto max-w-xl">
        <TableView load={{ kind: "loading" }} />
      </div>
    </Container>
  );
}
