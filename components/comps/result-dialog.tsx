"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { api } from "@/lib/client/api";
import { clampLoserFrames, resultBody } from "@/lib/client/comps-view";
import { useScanHandler } from "@/lib/client/use-scan-handler";
import type { Side } from "@/lib/comps/types";
import type { CompDTO } from "@/lib/domain/types";
import { Stepper } from "./stepper";

/** All the dialog needs, so the floor card (which has only the hold) can use it too. */
export interface ResultMatch {
  id: string;
  roundName: string;
  aName: string;
  bName: string;
  raceTo: number;
}

interface Props {
  compId: string;
  match: ResultMatch;
  /** Change a played result (manager PIN and reason), starting from the result that stands. */
  change?: { winner: Side | null; loserFrames: number | null };
  onClose: () => void;
  onDone?: (comp: CompDTO) => void;
}

/**
 * Who won, and the frames if staff have them. The winner always has the race; the loser's frames
 * step from 0 to one short of it, so only a valid score can be sent.
 */
export function ResultDialog({ compId, match, change, onClose, onDone }: Props) {
  const toast = useToast();
  const [winner, setWinner] = useState<Side | null>(change?.winner ?? null);
  const [loserFrames, setLoserFrames] = useState(() => clampLoserFrames(match.raceTo, change?.loserFrames ?? 0));
  const [withFrames, setWithFrames] = useState(change ? change.loserFrames !== null : true);

  // A barcode scan must not start a counter sale (or add to a bill) behind this.
  useScanHandler(() => undefined, true);

  const nameOf = (s: Side) => (s === "a" ? match.aName : match.bName);
  const unchanged =
    !!change && winner === change.winner && (withFrames ? loserFrames : null) === change.loserFrames;

  return (
    <ActionDialog
      title={change ? "Change result" : "Enter result"}
      description={`${match.roundName} · ${match.aName} v ${match.bName} · race to ${match.raceTo}`}
      requirePin={!!change}
      noReason={!change}
      submitLabel={change ? "Change result" : "Save result"}
      canSubmit={winner !== null && !unchanged}
      onClose={onClose}
      onSubmit={async ({ pin, reason }) => {
        if (!winner) return;
        const body = resultBody(winner, match.raceTo, withFrames ? loserFrames : null);
        const dto = change
          ? await api.compChangeResult(compId, match.id, body, pin, reason)
          : await api.compResult(compId, match.id, body);
        toast.show(`${nameOf(winner)} won`, "success");
        onDone?.(dto);
      }}
    >
      <div className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-sm font-semibold text-muted">Who won?</legend>
          <div className="grid grid-cols-2 gap-3">
            {(["a", "b"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={winner === s}
                onClick={() => setWinner(s)}
                className={`min-h-16 break-words rounded-xl border px-3 py-2 text-lg font-semibold transition-colors ${
                  winner === s ? "border-brand bg-brand text-on-brand" : "border-line bg-surface-2 text-chalk active:bg-line"
                }`}
              >
                {nameOf(s)}
                {winner === s ? <span className="block text-sm font-medium">Winner</span> : null}
              </button>
            ))}
          </div>
        </fieldset>

        {winner ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-semibold text-muted">Frames</legend>
            <ul className="divide-y divide-line rounded-xl border border-line bg-bg">
              {(["a", "b"] as const).map((s) => (
                <li key={s} className="flex min-h-16 items-center justify-between gap-3 px-4 py-2">
                  <span className={`min-w-0 break-words text-lg ${s === winner ? "font-semibold" : ""}`}>{nameOf(s)}</span>
                  {s === winner ? (
                    <span className={`mr-14 min-w-10 text-center text-2xl font-semibold tabular-nums ${withFrames ? "" : "text-muted"}`}>
                      {match.raceTo}
                    </span>
                  ) : (
                    <Stepper
                      label={`Frames for ${nameOf(s)}`}
                      value={loserFrames}
                      min={0}
                      max={Math.max(0, match.raceTo - 1)}
                      disabled={!withFrames}
                      onChange={setLoserFrames}
                    />
                  )}
                </li>
              ))}
            </ul>
            <label className="flex min-h-12 items-center gap-3 text-base">
              <input
                type="checkbox"
                className="size-6 accent-[#f47b20]"
                checked={!withFrames}
                onChange={(e) => setWithFrames(!e.target.checked)}
              />
              <span>Frames not known</span>
            </label>
          </fieldset>
        ) : null}
      </div>
    </ActionDialog>
  );
}
