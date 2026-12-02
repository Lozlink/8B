"use client";

import { useState, useSyncExternalStore } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Button, Notice } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useFloor } from "@/lib/client/floor-context";
import { isNativeShell, subscribeNativeShell } from "@/lib/client/native-shell";
import { playerState } from "@/lib/client/music-view";
import { useAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";

export function PlayerCard({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const { me } = useFloor();
  const { run, pending } = useAction();
  const [confirmMove, setConfirmMove] = useState(false);
  // Read after mount: false on the server and during hydration.
  const native = useSyncExternalStore(subscribeNativeShell, () => isNativeShell(), () => false);
  const state = playerState(tv, me?.device.id ?? null);

  const claim = () => void run(() => api.tvClaimPlayer(), { refetch: false }).then((r) => r && onTv(r));
  const release = () => void run(() => api.tvReleasePlayer(), { refetch: false }).then((r) => r && onTv(r));

  return (
    <section aria-labelledby="where-h" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 id="where-h" className="text-xl font-bold">
        Where it plays
      </h2>

      {state.kind === "none" ? (
        <>
          <p className="text-base text-muted">No iPad is playing the music.</p>
          <div>
            <Button variant="primary" disabled={pending} onClick={claim}>
              Play music on this iPad
            </Button>
          </div>
        </>
      ) : null}

      {state.kind === "here" ? (
        <>
          <p className="text-base font-semibold">Playing on this iPad</p>
          <p className="text-sm text-muted">
            To hear it on the Sonos: swipe down from the top-right corner, tap AirPlay and pick the room.
          </p>
          <p className="text-sm text-muted">
            {native ? "Keep this app open." : "Keep this app open with the screen on. The music pauses while you\u2019re in another app."}
          </p>
          <div>
            <Button disabled={pending} onClick={release}>
              Stop playing here
            </Button>
          </div>
        </>
      ) : null}

      {state.kind === "other" ? (
        <>
          <p className="text-base font-semibold">Playing on {state.label}</p>
          {!state.online ? <p className="text-sm text-muted">{state.label} doesn&apos;t have the app open.</p> : null}
          <div>
            <Button disabled={pending} onClick={() => setConfirmMove(true)}>
              Play on this iPad instead
            </Button>
          </div>
        </>
      ) : null}

      {tv.player.error ? <Notice tone="warn">{tv.player.error}</Notice> : null}

      {confirmMove && state.kind === "other" ? (
        <ActionDialog
          title="Play on this iPad?"
          description={`${state.label} stops and the music carries on here.`}
          noReason
          submitLabel="Play here"
          onClose={() => setConfirmMove(false)}
          onSubmit={async () => {
            onTv(await api.tvClaimPlayer());
          }}
        />
      ) : null}
    </section>
  );
}
