"use client";

import { useState } from "react";
import { Button } from "@/components/ui";
import { bracketSections, matchInDraw, matchState, resultOf, scoreText, sideLabel } from "@/lib/client/comps-view";
import type { Side } from "@/lib/comps/types";
import type { CompMatchDTO, CompSideDTO } from "@/lib/domain/types";
import { resultMatch } from "./board-section";
import { ResultDialog } from "./result-dialog";
import { CompSection, SubHeading, type CompCtx } from "./shared";

/**
 * The bracket as it stands: one column per round, scrolling sideways; for double elimination the
 * winners', losers' and final as their own rows. Byes are left out. A played result a manager can
 * still change has Change result.
 */
export function BracketSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  // The match as it was when Change result was tapped. A redraw, an undone draw or the comp ending closes it.
  const [changing, setChanging] = useState<CompMatchDTO | null>(null);
  if (changing && !matchInDraw(changing.id, comp)) setChanging(null);
  const sections = bracketSections(comp);
  if (sections.length === 0) return null;
  const canChange = comp.status === "running";

  return (
    <CompSection id="comp-bracket" title="Bracket">
      {sections.map((sec) => (
        <div key={sec.bracket} className="flex flex-col gap-2">
          {sec.title ? <SubHeading>{sec.title}</SubHeading> : null}
          <div className="-mx-4 overflow-x-auto overscroll-x-contain px-4 pb-2">
            <ol className="flex w-max items-stretch gap-3">
              {sec.columns.map((col) => (
                <li key={col.key} className="flex w-60 shrink-0 flex-col gap-2">
                  <p className="text-sm font-semibold text-muted">{col.name}</p>
                  <ul className="flex flex-1 flex-col justify-around gap-2">
                    {col.matches.map((m) => (
                      <li key={m.id}>
                        <MatchCard match={m} onChange={canChange && m.canChangeResult ? () => setChanging(m) : null} />
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          </div>
        </div>
      ))}

      {changing ? (
        <ResultDialog
          compId={comp.id}
          match={resultMatch(changing)}
          change={resultOf(changing)}
          onClose={() => setChanging(null)}
          onDone={ctx.accept}
        />
      ) : null}
    </CompSection>
  );
}

function MatchCard({ match: m, onChange }: { match: CompMatchDTO; onChange: (() => void) | null }) {
  const score = scoreText(m);
  const state = matchState(m);
  const label =
    m.status === "done" && m.winner
      ? `${m.roundName}: ${sideLabel(m.winner === "a" ? m.a : m.b)} beat ${sideLabel(m.winner === "a" ? m.b : m.a)}${score ? `, ${score}` : ""}`
      : `${m.roundName}: ${sideLabel(m.a)} v ${sideLabel(m.b)}, ${state}`;
  return (
    <div
      role="group"
      aria-label={label}
      className={`flex flex-col gap-1 rounded-xl border bg-bg p-3 ${m.status === "on_table" ? "border-brand" : "border-line"}`}
    >
      <p className="flex justify-between gap-2 text-sm text-muted">
        <span>{m.code}</span>
        <span className={m.status === "on_table" || m.status === "ready" ? "font-semibold text-chalk" : ""}>{state}</span>
      </p>
      <SideRow side={m.a} which="a" match={m} />
      <SideRow side={m.b} which="b" match={m} />
      {onChange ? (
        <Button variant="ghost" className="mt-1 w-full" onClick={onChange}>
          Change result
        </Button>
      ) : null}
    </div>
  );
}

function SideRow({ side, which, match: m }: { side: CompSideDTO; which: Side; match: CompMatchDTO }) {
  const decided = m.status === "done" && m.winner !== null;
  const won = decided && m.winner === which;
  const known = side.name !== null;
  return (
    <p className="flex items-baseline justify-between gap-2">
      <span
        className={`min-w-0 break-words ${known ? "text-base" : "text-sm text-muted"} ${won ? "font-bold" : ""} ${decided && !won ? "text-muted" : ""}`}
      >
        {sideLabel(side)}
        {won ? (
          <span className="ml-1.5" aria-hidden>
            ✓
          </span>
        ) : null}
      </span>
      {side.frames !== null && !m.walkover ? <span className={`tabular-nums ${won ? "font-bold" : "text-muted"}`}>{side.frames}</span> : null}
    </p>
  );
}
