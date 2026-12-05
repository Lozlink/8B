"use client";

import { useState } from "react";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { freeHolds, matchInDraw, onTableMatches, readyMatches, sideLabel } from "@/lib/client/comps-view";
import type { CompMatchDTO } from "@/lib/domain/types";
import { ResultDialog } from "./result-dialog";
import { CompSection, SubHeading, type CompCtx } from "./shared";

/** What the result dialog needs from a match on the comp page. */
export function resultMatch(m: CompMatchDTO) {
  return { id: m.id, roundName: m.roundName, aName: sideLabel(m.a), bName: sideLabel(m.b), raceTo: m.raceTo };
}

/**
 * The night's board: matches on tables now, and matches ready to play. Tap a ready match, then a
 * free held table, to put it on. A result can be entered for either.
 */
export function BoardSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  const [pickedId, setPickedId] = useState<string | null>(null);
  // A copy of the match as it was when Enter result was tapped. It stays while that match is in the
  // draw (if it has been played since, the server says so); a redraw or undone draw closes it.
  const [entering, setEntering] = useState<CompMatchDTO | null>(null);
  if (entering && !matchInDraw(entering.id, comp)) setEntering(null);

  const onTable = onTableMatches(comp);
  const ready = readyMatches(comp);
  const free = freeHolds(comp);
  // A match that's no longer ready (another iPad put it on) can't stay picked.
  const picked = ready.find((m) => m.id === pickedId) ?? null;
  const waiting = comp.matches.filter((m) => m.status === "waiting").length;

  const start = async (matchId: string, tableId: string) => {
    const r = await ctx.act(`start:${matchId}`, () => api.compStartMatch(comp.id, matchId, tableId));
    if (r) setPickedId(null);
  };

  return (
    <CompSection id="comp-board" title="Board">
      <div className="flex flex-col gap-2">
        <SubHeading>On tables</SubHeading>
        {onTable.length === 0 ? (
          <p className="text-muted">No match on a table.</p>
        ) : (
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {onTable.map((m) => (
              <li key={m.id} className="flex flex-col gap-3 rounded-xl border-2 border-brand bg-bg p-3">
                <div className="min-w-0">
                  <p className="text-2xl font-bold">{m.table?.name ?? "Table"}</p>
                  <p className="break-words text-xl font-semibold">
                    {sideLabel(m.a)} v {sideLabel(m.b)}
                  </p>
                  <p className="text-base text-muted">
                    {m.roundName} · race to {m.raceTo}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" onClick={() => setEntering(m)}>
                    Enter result
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={ctx.inFlight(`unstart:${m.id}`)}
                    onClick={() => void ctx.act(`unstart:${m.id}`, () => api.compUnstartMatch(comp.id, m.id))}
                  >
                    Take off table
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <SubHeading>Ready to play</SubHeading>
        {ready.length === 0 ? (
          <p className="text-muted">{waiting > 0 ? "Nothing ready. The next matches wait on results." : "Nothing left to play."}</p>
        ) : (
          <>
            <p className="text-sm text-muted">Tap a match, then a table.</p>
            <ul className="flex flex-col gap-2">
              {ready.map((m) => {
                const on = picked?.id === m.id;
                const busy = ctx.inFlight(`start:${m.id}`);
                return (
                  <li key={m.id} className={`flex flex-col gap-3 rounded-xl border bg-bg p-2 ${on ? "border-brand" : "border-line"}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-pressed={on}
                        disabled={busy}
                        onClick={() => setPickedId(on ? null : m.id)}
                        className={`flex min-h-14 min-w-0 flex-1 flex-col items-start justify-center rounded-lg px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                          on ? "bg-brand text-on-brand" : "active:bg-surface-2"
                        }`}
                      >
                        <span className="break-words text-lg font-semibold">
                          {sideLabel(m.a)} v {sideLabel(m.b)}
                        </span>
                        <span className={`text-sm ${on ? "" : "text-muted"}`}>
                          {m.roundName} · race to {m.raceTo}
                          {on ? " · picked" : ""}
                        </span>
                      </button>
                      <Button variant="ghost" onClick={() => setEntering(m)}>
                        Enter result
                      </Button>
                    </div>
                    {on ? (
                      free.length === 0 ? (
                        <p className="px-2 pb-1 text-warn">No free comp table. Hold one, or wait for a match to finish.</p>
                      ) : (
                        <div role="group" aria-label="Put it on" className="flex flex-wrap items-center gap-2 px-1 pb-1">
                          <span className="text-sm font-semibold text-muted">Put it on</span>
                          {free.map((h) => (
                            <Button key={h.tableId} variant="primary" disabled={busy} onClick={() => void start(m.id, h.tableId)}>
                              {h.tableName}
                            </Button>
                          ))}
                        </div>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>

      {entering ? (
        <ResultDialog compId={comp.id} match={resultMatch(entering)} onClose={() => setEntering(null)} onDone={ctx.accept} />
      ) : null}
    </CompSection>
  );
}

