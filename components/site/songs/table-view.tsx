"use client";

import { useEffect, useState } from "react";
import type { PublicTableDTO } from "@/lib/domain/types";
import { formatClock, formatMoney, liveElapsedS, spokenClock } from "@/lib/site/song-requests";
import { Ball } from "../ball";
import { SiteLink } from "../site-link";
import { copy } from "./copy";

const c = copy.table;

export type TableLoad =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: PublicTableDTO; /** ms since epoch, when this phone got the answer. */ receivedAt: number };

const pill = {
  running: { label: c.running, dot: "bg-brand motion-safe:animate-pulse", text: "text-chalk" },
  paused: { label: c.paused, dot: "bg-warn", text: "text-warn" },
  stopped: { label: c.stopped, dot: "bg-chalk", text: "text-chalk" },
} as const;

function Clock({ data, receivedAt, big }: { data: PublicTableDTO; receivedAt: number; big: boolean }) {
  const bill = data.bill;
  const running = bill?.state === "running";
  const [now, setNow] = useState(receivedAt);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!bill) return null;
  const secs = running ? liveElapsedS(bill.elapsedS, receivedAt, now) : Math.max(0, Math.floor(bill.elapsedS));
  return (
    <p
      className={`display tabular-nums ${big ? "text-[clamp(4rem,20vw,7rem)]" : "text-[clamp(2.5rem,12vw,3.5rem)]"} ${bill.state === "paused" ? "text-chalk/70" : "text-chalk"}`}
      // Ticking every second would have a screen reader read it out forever; say it plainly instead.
      aria-label={`${c.timeLabel} ${spokenClock(secs)}`}
    >
      <span aria-hidden="true">{formatClock(secs)}</span>
    </p>
  );
}

/** The table's name and what's on its clock. Nothing else about the bill is ever shown here. */
export function TableView({ load }: { load: TableLoad & { onRetry?: () => void } }) {
  const name = load.kind === "ready" ? load.data.tableName : load.kind === "missing" ? c.missingHeading : c.fallbackName;
  const bill = load.kind === "ready" ? load.data.bill : null;
  const stopped = bill?.state === "stopped";

  return (
    <div>
      <h1 className="display text-[clamp(3rem,14vw,6rem)] text-chalk">{name}</h1>
      <div className="chalk-rule mt-5" />

      {load.kind === "loading" ? (
        <div className="felt mt-8 grid min-h-48 place-items-center p-6" role="status">
          <p className="text-lg font-semibold text-chalk/80 motion-safe:animate-pulse">{c.checking}…</p>
        </div>
      ) : null}

      {load.kind === "error" ? (
        <div role="alert" className="mt-8 rounded-xl border-2 border-danger/60 bg-danger/10 p-4">
          <p className="text-base text-danger-text">{load.message}</p>
          {load.onRetry ? (
            <button type="button" onClick={load.onRetry} className="mt-3 inline-flex min-h-11 items-center rounded-lg border-2 border-chalk/25 px-5 text-base font-bold text-chalk hover:border-brand">
              {c.retry}
            </button>
          ) : null}
        </div>
      ) : null}

      {load.kind === "missing" ? (
        <div className="mt-8">
          <p className="text-xl leading-relaxed text-muted">{c.missing}</p>
          <SiteLink
            href="/songs"
            className="mt-6 inline-flex min-h-12 items-center rounded-lg bg-brand px-6 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark"
          >
            {c.missingLink}
          </SiteLink>
        </div>
      ) : null}

      {load.kind === "ready" && !bill ? (
        <div className="mt-8 flex items-center gap-4">
          <Ball n="cue" style={{ "--d": "3rem" } as React.CSSProperties} />
          <div className="text-xl leading-snug">
            <p className="text-chalk">{c.free}</p>
            <p className="text-muted">{c.freeHint}</p>
          </div>
        </div>
      ) : null}

      {load.kind === "ready" && bill ? (
        <div className="felt mt-8 p-6 sm:p-8">
          <p className={`flex items-center gap-2.5 text-sm font-bold uppercase tracking-[0.16em] ${pill[bill.state].text}`}>
            <span aria-hidden="true" className={`size-2.5 rounded-full ${pill[bill.state].dot}`} />
            {pill[bill.state].label}
          </p>

          {stopped ? (
            <>
              <p className="mt-6 text-sm font-semibold uppercase tracking-[0.16em] text-chalk/80">{c.toPay}</p>
              <p className="display mt-1 text-[clamp(4rem,20vw,7rem)] tabular-nums text-chalk">{formatMoney(bill.amountCents)}</p>
              <div className="mt-6 flex items-end justify-between gap-4 border-t border-chalk/20 pt-4">
                <div>
                  <p className="text-sm font-semibold uppercase tracking-[0.16em] text-chalk/80">{c.timeLabel}</p>
                  <Clock data={load.data} receivedAt={load.receivedAt} big={false} />
                </div>
              </div>
              <p className="mt-4 text-lg text-chalk/90">{c.stoppedHint}</p>
            </>
          ) : (
            <>
              <p className="mt-6 text-sm font-semibold uppercase tracking-[0.16em] text-chalk/80">{c.timeLabel}</p>
              <Clock data={load.data} receivedAt={load.receivedAt} big />
              <div className="mt-6 border-t border-chalk/20 pt-4">
                <p className="text-sm font-semibold uppercase tracking-[0.16em] text-chalk/80">{c.soFar}</p>
                <p className="display mt-1 text-[clamp(2.5rem,12vw,3.5rem)] tabular-nums text-chalk">{formatMoney(bill.amountCents)}</p>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
