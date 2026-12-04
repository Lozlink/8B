"use client";

import { useState } from "react";
import { Button, Notice, Sheet } from "@/components/ui";
import { api } from "@/lib/client/api";
import { holdableTables, matchLine } from "@/lib/client/comps-view";
import { useFloor } from "@/lib/client/floor-context";
import { CompSection, type CompCtx } from "./shared";

/**
 * Tables held for the comp: hold free ones from the floor, release one with no match on it. A held
 * table can't be started, and the floor shows it as "Comp".
 */
export function TablesSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  const { floor } = useFloor();
  const [picking, setPicking] = useState(false);
  const holdable = floor ? holdableTables(floor) : [];
  const byId = new Map(comp.matches.map((m) => [m.id, m]));

  return (
    <CompSection
      id="comp-tables"
      title="Tables"
      aside={
        <Button disabled={!floor} onClick={() => setPicking(true)}>
          Hold tables
        </Button>
      }
    >
      {comp.holds.length === 0 ? (
        <p className="text-muted">No tables held.</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {comp.holds.map((h) => {
            const m = h.matchId ? byId.get(h.matchId) : undefined;
            const key = `release:${h.tableId}`;
            return (
              <li key={h.tableId} className="flex min-h-16 items-center justify-between gap-3 rounded-xl border border-line bg-bg px-3 py-2">
                <div className="min-w-0">
                  <p className="text-lg font-semibold">{h.tableName}</p>
                  <p className="break-words text-sm text-muted">{h.matchId ? (m ? matchLine(m) : "Match on") : "Free for the next match"}</p>
                </div>
                {h.matchId ? null : (
                  <Button
                    className="shrink-0"
                    disabled={ctx.inFlight(key)}
                    aria-label={`Release ${h.tableName}`}
                    onClick={() => void ctx.act(key, () => api.compReleaseTable(comp.id, h.tableId))}
                  >
                    Release
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {picking ? (
        <HoldSheet
          tables={holdable}
          pending={ctx.inFlight("hold")}
          onClose={() => setPicking(false)}
          onHold={async (ids) => {
            const r = await ctx.act("hold", () => api.compHoldTables(comp.id, ids));
            if (r) setPicking(false);
          }}
        />
      ) : null}
    </CompSection>
  );
}

function HoldSheet({
  tables,
  pending,
  onClose,
  onHold,
}: {
  tables: { id: string; name: string }[];
  pending: boolean;
  onClose: () => void;
  onHold: (ids: string[]) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const ids = tables.filter((t) => chosen.has(t.id)).map((t) => t.id);
  return (
    <Sheet title="Hold tables" onClose={onClose} raised locked={pending}>
      <div className="flex flex-col gap-4">
        {tables.length === 0 ? (
          <Notice tone="info">No free tables right now.</Notice>
        ) : (
          <>
            <p className="text-muted">Pick the tables the comp needs.</p>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {tables.map((t) => {
                const on = chosen.has(t.id);
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      aria-pressed={on}
                      disabled={pending}
                      onClick={() =>
                        setChosen((prev) => {
                          const next = new Set(prev);
                          if (next.has(t.id)) next.delete(t.id);
                          else next.add(t.id);
                          return next;
                        })
                      }
                      className={`flex min-h-14 w-full items-center justify-center rounded-xl border px-3 text-lg font-semibold transition-colors disabled:opacity-50 ${
                        on ? "border-brand bg-brand text-on-brand" : "border-line bg-surface-2 text-chalk active:bg-line"
                      }`}
                    >
                      {t.name}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Button size="lg" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button size="lg" variant="primary" disabled={ids.length === 0 || pending} onClick={() => void onHold(ids)}>
            {pending ? "Holding…" : ids.length > 1 ? `Hold ${ids.length} tables` : "Hold table"}
          </Button>
        </div>
      </div>
    </Sheet>
  );
}
