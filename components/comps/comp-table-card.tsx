"use client";

import Link from "next/link";
import { useState } from "react";
import { Badge, Button } from "@/components/ui";
import type { FloorCompHoldDTO, TableDTO } from "@/lib/domain/types";
import { ResultDialog } from "./result-dialog";

/** A link that looks like a secondary Button. */
export const linkButtonClass =
  "inline-flex min-h-12 select-none items-center justify-center gap-2 rounded-xl border border-line bg-surface-2 px-4 text-base font-semibold text-chalk transition-colors active:bg-line";

/**
 * A table held for a comp, on the floor, in place of the usual card: the comp's name, and the
 * match on it (with Enter result) or that it's free for the next one.
 */
export function CompTableCard({ table, hold }: { table: TableDTO; hold: FloorCompHoldDTO }) {
  // A copy of the match as it was when Enter result was tapped. The floor refreshing behind the
  // dialog never swaps it for the next match on this table: a result for a match that has moved on
  // gets the server's refusal instead.
  const [entering, setEntering] = useState<NonNullable<FloorCompHoldDTO["match"]> | null>(null);
  const m = hold.match;

  return (
    <article
      aria-label={`${table.name}, held for ${hold.compName}`}
      className="flex min-h-64 w-full flex-col rounded-2xl border-2 border-brand bg-surface p-4"
    >
      <header className="flex items-center justify-between gap-2">
        <h2 className="truncate text-2xl font-bold">{table.name}</h2>
        <Badge tone="neutral">Comp</Badge>
      </header>
      <p className="mt-1 truncate text-xl font-semibold">{hold.compName}</p>

      <div className="flex flex-1 flex-col justify-center py-3">
        {m ? (
          <>
            <p className="break-words text-2xl font-semibold leading-tight">
              {m.aName} v {m.bName}
            </p>
            <p className="mt-1 text-base text-muted">
              {m.roundName} · race to {m.raceTo}
            </p>
          </>
        ) : (
          <p className="text-2xl font-semibold text-muted">Free for the next match</p>
        )}
      </div>

      <div className="mt-2 flex flex-col gap-2">
        {m ? (
          <Button variant="primary" size="lg" full onClick={() => setEntering(m)}>
            Enter result
          </Button>
        ) : null}
        <Link href={`/comps/${encodeURIComponent(hold.compId)}`} className={`${linkButtonClass} w-full`}>
          Open comp
        </Link>
      </div>

      {entering ? (
        <ResultDialog
          compId={hold.compId}
          match={{ id: entering.id, roundName: entering.roundName, aName: entering.aName, bName: entering.bName, raceTo: entering.raceTo }}
          onClose={() => setEntering(null)}
        />
      ) : null}
    </article>
  );
}
