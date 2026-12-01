"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { TrackThumb } from "@/components/music/track-thumb";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useKeyedAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { formatDuration } from "@/lib/domain/youtube";

export function QueueCard({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const { run, busy } = useKeyedAction();
  const [confirmClear, setConfirmClear] = useState(false);

  const act = (key: string, fn: () => Promise<TvDTO>) => void run(key, fn, { refetch: false }).then((r) => r && onTv(r));

  return (
    <section aria-labelledby="queue-h" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="queue-h" className="text-xl font-bold">
          Up next
        </h2>
        {tv.queue.length > 0 ? (
          <Button variant="ghost" onClick={() => setConfirmClear(true)}>
            Clear queue
          </Button>
        ) : null}
      </div>

      {tv.queue.length === 0 ? (
        <p className="text-base text-muted">Nothing queued.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {tv.queue.map((item, i) => {
            const disabled = busy(item.id);
            return (
              <li key={item.id} className="flex flex-col gap-3 rounded-xl border border-line bg-bg p-3">
                <div className="flex gap-3">
                  <TrackThumb videoId={item.videoId} className="w-28 sm:w-36" />
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-base font-semibold leading-snug">{item.title}</p>
                    <p className="truncate text-sm text-muted">
                      {item.channel ?? "YouTube"}
                      {item.durationS ? ` · ${formatDuration(item.durationS)}` : ""}
                    </p>
                    <p className="truncate text-sm text-muted">
                      {item.addedByName ? `Added by ${item.addedByName}` : "Added by staff"}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" disabled={disabled} onClick={() => act(item.id, () => api.tvPlayNow(item.id))}>
                    Play now
                  </Button>
                  {i > 0 ? (
                    <Button disabled={disabled} onClick={() => act(item.id, () => api.tvPlayNext(item.id))}>
                      Play next
                    </Button>
                  ) : null}
                  <Button variant="ghost" disabled={disabled} onClick={() => act(item.id, () => api.tvRemove(item.id))}>
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {confirmClear ? (
        <ActionDialog
          title="Clear the queue?"
          description="Everything waiting is taken off. What's playing now finishes."
          noReason
          danger
          submitLabel="Clear queue"
          onClose={() => setConfirmClear(false)}
          onSubmit={async () => {
            onTv(await api.tvClear());
          }}
        />
      ) : null}
    </section>
  );
}
