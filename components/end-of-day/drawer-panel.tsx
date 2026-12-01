"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { CountFloatDialog } from "@/components/drawer/count-float-dialog";
import { MoveCashDialog } from "@/components/drawer/move-cash-dialog";
import { MUTED } from "@/components/end-of-day/day-figures";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { countedByline, movementLabel } from "@/lib/client/drawer";
import type { CashMovementDTO, CashMovementKind, DayCloseStateDTO } from "@/lib/domain/types";
import { formatTime } from "@/lib/format";
import { formatCents } from "@/lib/pricing";

type Dialog =
  | { kind: "count" }
  | { kind: "recount" }
  | { kind: "move"; move: CashMovementKind }
  | { kind: "void"; movement: CashMovementDTO }
  | null;

/**
 * The cash drawer for one business day: the float that stands, cash paid in and out, and what was
 * entered. Every change calls `reload` so the expected cash below moves with it.
 */
export function DrawerPanel({ state, tz, reload }: { state: DayCloseStateDTO; tz: string; reload: () => Promise<void> }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);
  const { opening, opens, movements } = state;
  const earlier = opens.filter((o) => o.id !== opening?.id);
  // Paid in and out are entered "now", so only the day running now takes new ones.
  const canMove = state.isCurrent;

  return (
    <section aria-label="Cash drawer" className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4 print:hidden">
      <h2 className="text-xl font-semibold">Cash drawer</h2>

      <div className="flex flex-wrap items-center justify-between gap-3">
        {opening ? (
          <div className="min-w-0">
            <p className="text-sm font-semibold text-muted">Float</p>
            <p className="text-2xl font-bold tabular-nums">{formatCents(opening.floatCents)}</p>
            <p className={`text-sm tabular-nums ${MUTED}`}>
              {countedByline(opening.openedAt, opening.openedByName, tz)}
              {opening.deviceLabel ? ` on ${opening.deviceLabel}` : ""}
            </p>
            {opening.note ? <p className="break-words text-sm">{opening.note}</p> : null}
            {opening.reason ? (
              <p className={`break-words text-sm ${MUTED}`}>
                Recounted{opening.approvedByName ? `, approved by ${opening.approvedByName}` : ""}: {opening.reason}
              </p>
            ) : null}
          </div>
        ) : state.canOpen ? (
          <div className="min-w-0">
            <p className="font-semibold">The float hasn&rsquo;t been counted.</p>
            <p className={MUTED}>Count it before the first cash sale.</p>
          </div>
        ) : (
          <p className={`min-w-0 ${MUTED}`}>This day was never opened. Its float is typed when the day is closed.</p>
        )}
        {opening ? (
          <Button onClick={() => setDialog({ kind: "recount" })}>Recount (manager)</Button>
        ) : state.canOpen ? (
          <Button variant="primary" onClick={() => setDialog({ kind: "count" })}>
            Count float
          </Button>
        ) : null}
      </div>

      {earlier.length > 0 ? (
        <details className="rounded-xl border border-line bg-bg">
          <summary className="flex min-h-12 cursor-pointer select-none items-center px-4 py-2 font-semibold">
            Earlier counts ({earlier.length})
          </summary>
          <ul className="divide-y divide-line border-t border-line">
            {earlier.map((o) => (
              <li key={o.id} className="px-4 py-2">
                <p className="tabular-nums">
                  <span className="font-semibold">{formatCents(o.floatCents)}</span>{" "}
                  <span className={MUTED}>{countedByline(o.openedAt, o.openedByName, tz)}</span>
                </p>
                {o.reason ? <p className={`break-words text-sm ${MUTED}`}>{o.reason}</p> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <dl className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
            <div>
              <dt className="text-sm text-muted">Paid in</dt>
              <dd className="text-xl font-semibold">{formatCents(state.paidInCents)}</dd>
            </div>
            <div>
              <dt className="text-sm text-muted">Paid out</dt>
              <dd className="text-xl font-semibold">{formatCents(state.paidOutCents)}</dd>
            </div>
          </dl>
          {canMove ? (
            <div className="flex gap-2">
              <Button onClick={() => setDialog({ kind: "move", move: "in" })}>Paid in</Button>
              <Button onClick={() => setDialog({ kind: "move", move: "out" })}>Paid out</Button>
            </div>
          ) : null}
        </div>

        {movements.length === 0 ? (
          <p className={MUTED}>Nothing paid in or out.</p>
        ) : (
          <ul className="divide-y divide-line rounded-xl border border-line bg-bg">
            {movements.map((m) => (
              <MovementRow key={m.id} m={m} tz={tz} onVoid={() => setDialog({ kind: "void", movement: m })} />
            ))}
          </ul>
        )}
      </div>

      {dialog?.kind === "count" ? (
        <CountFloatDialog mode="first" startCents={state.suggestedFloatCents} onClose={() => setDialog(null)} onDone={reload} />
      ) : null}
      {dialog?.kind === "recount" && opening ? (
        <CountFloatDialog
          mode="recount"
          startCents={opening.floatCents}
          date={state.businessDate}
          onClose={() => setDialog(null)}
          onDone={reload}
        />
      ) : null}
      {dialog?.kind === "move" ? (
        <MoveCashDialog kind={dialog.move} onClose={() => setDialog(null)} onDone={reload} />
      ) : null}
      {dialog?.kind === "void" ? (
        <ActionDialog
          title={`Void ${movementLabel(dialog.movement.kind).toLowerCase()}`}
          description={`${movementLabel(dialog.movement.kind)} ${formatCents(dialog.movement.amountCents)}: ${dialog.movement.reason}. It stays on record, struck through, and no longer counts.`}
          requirePin
          danger
          submitLabel="Void it"
          onClose={() => setDialog(null)}
          onSubmit={async ({ pin, reason }) => {
            await api.voidPayInOut(dialog.movement.id, pin, reason);
            toast.show("Voided.", "success");
            await reload();
          }}
        />
      ) : null}
    </section>
  );
}

function MovementRow({ m, tz, onVoid }: { m: CashMovementDTO; tz: string; onVoid: () => void }) {
  const voided = m.voided;
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <p className={voided ? "text-muted line-through" : ""}>
          <span className="font-semibold">{movementLabel(m.kind)}</span>{" "}
          <span className="tabular-nums">{formatCents(m.amountCents)}</span>
          <span className="break-words"> · {m.reason}</span>
        </p>
        <p className={`text-sm tabular-nums ${MUTED}`}>
          {formatTime(m.at, tz)} by {m.byName}
          {m.deviceLabel ? ` on ${m.deviceLabel}` : ""}
        </p>
        {voided ? (
          <p className="break-words text-sm font-semibold">
            Voided {formatTime(voided.at, tz)} by {voided.byName}, approved by {voided.approvedByName}: {voided.reason}
          </p>
        ) : null}
      </div>
      {voided ? null : (
        <Button variant="ghost" onClick={onVoid} aria-label={`Void ${movementLabel(m.kind).toLowerCase()} ${formatCents(m.amountCents)}`}>
          Void
        </Button>
      )}
    </li>
  );
}
