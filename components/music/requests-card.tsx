"use client";

import { useEffect, useState } from "react";
import { TrackThumb } from "@/components/music/track-thumb";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { agoLabel, requestSourceLabel } from "@/lib/client/music-view";
import { useAction, useKeyedAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { formatDuration } from "@/lib/domain/youtube";

export function RequestsCard({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const { run, busy } = useKeyedAction();
  const toggle = useAction();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const act = (key: string, fn: () => Promise<TvDTO>) => void run(key, fn, { refetch: false }).then((r) => r && onTv(r));
  const setOpen = (open: boolean) => void toggle.run(() => api.tvRequestsOpen(open), { refetch: false }).then((r) => r && onTv(r));

  const { requests, requestsOpen } = tv;
  const compact = requests.length === 0 && requestsOpen;

  return (
    <section aria-labelledby="requests-h" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 id="requests-h" className="text-xl font-bold">
            Requests
            {requests.length > 0 ? <span className="ml-2 text-muted">{requests.length}</span> : null}
          </h2>
          {compact ? <p className="text-base text-muted">None waiting.</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <span id="requests-open-label" className="text-base font-semibold">
            Take requests
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={requestsOpen}
            aria-labelledby="requests-open-label"
            disabled={toggle.pending}
            onClick={() => setOpen(!requestsOpen)}
            className={`flex h-12 w-20 shrink-0 items-center rounded-full border px-1 transition-colors disabled:opacity-60 ${
              requestsOpen ? "justify-end border-brand bg-brand" : "justify-start border-line bg-surface-2"
            }`}
          >
            <span aria-hidden className="size-9 rounded-full bg-white shadow" />
          </button>
        </div>
      </div>

      {!requestsOpen ? <p className="text-base text-muted">Requests are off. Customers see that on the request page.</p> : null}

      {requests.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {requests.map((r) => {
            const disabled = busy(r.id);
            return (
              <li key={r.id} className="flex flex-col gap-3 rounded-xl border border-line bg-bg p-3">
                <div className="flex gap-3">
                  <TrackThumb videoId={r.videoId} className="w-28 sm:w-36" />
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-base font-semibold leading-snug">{r.title}</p>
                    <p className="truncate text-sm text-muted">
                      {r.channel ?? "YouTube"}
                      {r.durationS ? ` · ${formatDuration(r.durationS)}` : ""}
                    </p>
                    <p className="truncate text-sm text-muted">
                      {requestSourceLabel(r.tableName)} · {agoLabel(r.createdAt, nowMs)}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" disabled={disabled} onClick={() => act(r.id, () => api.tvApproveRequest(r.id))}>
                    Approve
                  </Button>
                  <Button disabled={disabled} onClick={() => act(r.id, () => api.tvDeclineRequest(r.id))}>
                    Decline
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
