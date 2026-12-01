"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";
import { TrackThumb } from "@/components/music/track-thumb";
import { api } from "@/lib/client/api";
import {
  isAdvancing,
  livePositionS,
  nowAddedByLabel,
  progressFraction,
} from "@/lib/client/music-view";
import { useLocalTick } from "@/lib/client/ticker";
import { useAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { formatDuration } from "@/lib/domain/youtube";

const VOLUME_DEBOUNCE_MS = 300;

interface Props {
  tv: TvDTO;
  /** Server clock minus local clock, ms. */
  offsetMs: number;
  onTv: (tv: TvDTO) => void;
}

export function NowPlaying({ tv, offsetMs, onTv }: Props) {
  const tick = useLocalTick();
  const { run, pending } = useAction();
  const now = tv.now;
  const idle = tv.mode === "idle";

  const position = tick === 0 ? null : livePositionS(tv, tick, offsetMs);
  const frac = progressFraction(position, now?.durationS ?? null);
  const advancing = isAdvancing(tv);

  // Volume: the slider follows the finger; only the last value is sent, after a pause.
  const [draft, setDraft] = useState<number | null>(null);
  const latest = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sending = useRef(false);
  const { run: runVolume } = useAction();
  useEffect(() => () => clearTimeout(timer.current), []);

  const flush = async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      while (latest.current !== null) {
        const v = latest.current;
        const res = await runVolume(() => api.tvVolume(v), { refetch: false });
        if (res) onTv(res);
        if (latest.current === v) {
          latest.current = null;
          setDraft(null);
        }
      }
    } finally {
      sending.current = false;
    }
  };

  const onVolume = (v: number) => {
    setDraft(v);
    latest.current = v;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), VOLUME_DEBOUNCE_MS);
  };
  const volume = draft ?? tv.volume;

  const title = now ? (now.title ?? (now.itemId ? "Untitled video" : "House playlist")) : null;
  const added = nowAddedByLabel(tv);

  return (
    <section aria-labelledby="now-h" className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4">
      <h2 id="now-h" className="text-xl font-bold">
        Now playing
      </h2>

      {idle ? (
        <p className="py-6 text-center text-lg text-muted">Nothing playing. Add something below.</p>
      ) : now && title ? (
        <div className="flex flex-col gap-4 sm:flex-row">
          <TrackThumb videoId={now.videoId} className="w-full sm:w-56" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="break-words text-xl font-bold leading-snug">{title}</p>
            {now.channel ? <p className="truncate text-base text-muted">{now.channel}</p> : null}
            {added ? <p className="text-base text-muted">{added}</p> : null}
            {tv.paused ? <p className="text-base font-semibold text-info">Paused</p> : null}
          </div>
        </div>
      ) : (
        <p className="py-6 text-center text-lg text-muted">Starting up…</p>
      )}

      {!idle && now ? (
        <div className="flex flex-col gap-1.5">
          <div
            role="progressbar"
            aria-label="Track progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={frac === null ? undefined : Math.round(frac * 100)}
            className="h-2.5 w-full overflow-hidden rounded-full bg-surface-2"
          >
            <div
              className={`h-full rounded-full ${advancing ? "bg-brand" : "bg-muted"}`}
              style={{ width: `${Math.round((frac ?? 0) * 1000) / 10}%` }}
            />
          </div>
          <p className="text-sm tabular-nums text-muted">
            {formatDuration(position ?? 0)}
            {now.durationS !== null && now.durationS > 0 ? ` / ${formatDuration(now.durationS)}` : ""}
          </p>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3">
        <Button
          size="lg"
          variant="primary"
          disabled={idle || pending}
          onClick={() => void run(() => api.tvPause(!tv.paused), { refetch: false }).then((r) => r && onTv(r))}
        >
          {tv.paused ? "Play" : "Pause"}
        </Button>
        <Button
          size="lg"
          disabled={idle || pending}
          onClick={() => void run(() => api.tvSkip(), { refetch: false }).then((r) => r && onTv(r))}
        >
          Skip
        </Button>
      </div>

      <label className="flex flex-col gap-1">
        <span className="flex items-baseline justify-between text-sm font-semibold text-muted">
          <span>Volume</span>
          <span className="tabular-nums">{volume}%</span>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={volume}
          onChange={(e) => onVolume(Number(e.target.value))}
          className="h-12 w-full cursor-pointer accent-brand"
        />
      </label>

    </section>
  );
}
