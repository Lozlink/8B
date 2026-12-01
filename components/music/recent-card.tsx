"use client";

import { TrackThumb } from "@/components/music/track-thumb";
import { Badge, Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { recentStatus } from "@/lib/client/music-view";
import { useKeyedAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { formatDuration } from "@/lib/domain/youtube";

export function RecentCard({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const { run, busy } = useKeyedAction();
  if (tv.recent.length === 0) return null;

  return (
    <section aria-labelledby="recent-h" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 id="recent-h" className="text-xl font-bold">
        Recently played
      </h2>
      <ul className="flex flex-col gap-3">
        {tv.recent.map((item) => {
          const st = recentStatus(item.status);
          return (
            <li key={item.id} className="flex flex-col gap-2 rounded-xl border border-line bg-bg p-3">
              <div className="flex gap-3">
                <TrackThumb videoId={item.videoId} className="w-24" />
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-base font-semibold leading-snug">{item.title}</p>
                  <p className="truncate text-sm text-muted">
                    {item.channel ?? "YouTube"}
                    {item.durationS ? ` · ${formatDuration(item.durationS)}` : ""}
                  </p>
                  <div className="mt-1">
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </div>
                </div>
              </div>
              {item.status === "failed" && item.error ? <p className="text-sm text-danger-text">{item.error}</p> : null}
              <div>
                <Button
                  disabled={busy(item.id)}
                  onClick={() =>
                    void run(item.id, () => api.tvAdd(item.videoId, item.durationS), { refetch: false }).then(
                      (r) => r && onTv(r),
                    )
                  }
                >
                  Add again
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
