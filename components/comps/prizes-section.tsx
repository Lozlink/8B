"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button, Field, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { checkPrizeAmount, nextPrizePlace, ordinal, playersIn, suggestedPrizePlayer } from "@/lib/client/comps-view";
import { newRequestId } from "@/lib/client/refund-request";
import type { CompDTO } from "@/lib/domain/types";
import { formatTime } from "@/lib/format";
import { formatCents } from "@/lib/pricing";
import { Stepper } from "./stepper";
import { CompSection, SubHeading, type CompCtx } from "./shared";

/** The pool (entry fees on paid bills), what's been paid out, the placings, and prizes paid from the drawer. */
export function PrizesSection({ ctx }: { ctx: CompCtx }) {
  const { comp, tz } = ctx;
  const [paying, setPaying] = useState(false);
  const canPay = (comp.status === "running" || comp.status === "finished") && playersIn(comp).length > 0;
  // Called off (or the draw undone) on another iPad while the dialog was open: it closes.
  if (paying && !canPay) setPaying(false);

  return (
    <CompSection
      id="comp-prizes"
      title="Prizes"
      aside={
        canPay ? (
          <Button variant="primary" onClick={() => setPaying(true)}>
            Pay prize
          </Button>
        ) : null
      }
    >
      <dl className="grid grid-cols-2 gap-3 sm:max-w-md">
        <div className="rounded-xl border border-line bg-bg px-4 py-3">
          <dt className="text-sm font-semibold text-muted">Pool</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatCents(comp.poolCents)}</dd>
        </div>
        <div className="rounded-xl border border-line bg-bg px-4 py-3">
          <dt className="text-sm font-semibold text-muted">Paid out</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatCents(comp.paidOutCents)}</dd>
        </div>
      </dl>

      {comp.placings.length > 0 ? (
        <div className="flex flex-col gap-2">
          <SubHeading>Placings</SubHeading>
          <ol className="flex flex-col divide-y divide-line rounded-xl border border-line">
            {comp.placings.map((p) => (
              <li key={p.place} className="flex gap-4 px-4 py-2 text-base">
                <span className="w-12 shrink-0 font-semibold">{ordinal(p.place)}</span>
                <span className="min-w-0 break-words">{p.names.join(", ")}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {comp.prizes.length > 0 ? (
        <div className="flex flex-col gap-2">
          <SubHeading>Paid</SubHeading>
          <ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
            {comp.prizes.map((p) => (
              <li key={p.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2">
                <span className={p.voided ? "text-muted line-through" : ""}>
                  {ordinal(p.place)} · {p.playerName}
                </span>
                <span className="flex items-baseline gap-3">
                  <span className={`tabular-nums ${p.voided ? "text-muted line-through" : "font-semibold"}`}>{formatCents(p.amountCents)}</span>
                  <span className="text-sm text-muted">
                    {p.voided ? "Voided · " : ""}
                    {p.byName}, {formatTime(p.at, tz)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {paying ? <PayPrizeDialog comp={comp} onClose={() => setPaying(false)} onPaid={ctx.accept} /> : null}
    </CompSection>
  );
}

function PayPrizeDialog({ comp, onClose, onPaid }: { comp: CompDTO; onClose: () => void; onPaid: (dto: CompDTO) => void }) {
  const toast = useToast();
  // One id per prize, kept across retries: a retry after a lost answer can't pay it twice.
  const [movementId] = useState(() => newRequestId());
  const [place, setPlace] = useState(() => nextPrizePlace(comp));
  const [playerId, setPlayerId] = useState<string | null>(() => suggestedPrizePlayer(comp, nextPrizePlace(comp)));
  const [amount, setAmount] = useState("");
  const check = checkPrizeAmount(amount);
  const players = playersIn(comp)
    .slice()
    .sort((a, b) => (a.place ?? 999) - (b.place ?? 999));
  const player = players.find((p) => p.id === playerId) ?? null;
  const maxPlace = Math.max(1, players.length);

  return (
    <ActionDialog
      title="Pay prize"
      description="Paid out of the cash drawer."
      noReason
      submitLabel={check.ok && player ? `Pay ${formatCents(check.amountCents)}` : "Pay prize"}
      canSubmit={check.ok && player !== null}
      onClose={onClose}
      onSubmit={async () => {
        if (!check.ok || !player) return;
        onPaid(await api.compPayPrize(comp.id, { movementId, playerId: player.id, place, amountCents: check.amountCents }));
        toast.show(`${ordinal(place)} prize paid to ${player.name}`, "success");
      }}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-muted">Place</span>
          <div className="flex items-center gap-3">
            <Stepper
              label="Place"
              value={place}
              min={1}
              max={maxPlace}
              onChange={(n) => {
                setPlace(n);
                const suggested = suggestedPrizePlayer(comp, n);
                if (suggested) setPlayerId(suggested);
              }}
            />
            <span className="text-lg font-semibold">{ordinal(place)}</span>
          </div>
        </div>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1.5 text-sm font-semibold text-muted">Player</legend>
          <ul className="grid max-h-60 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
            {players.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  aria-pressed={playerId === p.id}
                  onClick={() => setPlayerId(p.id)}
                  className={`flex min-h-12 w-full flex-col items-start justify-center rounded-xl border px-3 py-1 text-left transition-colors ${
                    playerId === p.id ? "border-brand bg-brand text-on-brand" : "border-line bg-surface-2 text-chalk active:bg-line"
                  }`}
                >
                  <span className="break-words font-semibold">{p.name}</span>
                  {p.place !== null ? <span className="text-sm">{ordinal(p.place)}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </fieldset>

        <Field label="Amount">
          <div className="relative">
            <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
              $
            </span>
            <input
              className={`${inputClass} pl-7 tabular-nums`}
              inputMode="decimal"
              autoComplete="off"
              maxLength={9}
              placeholder="50.00"
              aria-describedby="prize-error"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
        </Field>
        <p id="prize-error" className="-mt-3 min-h-5 text-sm text-danger-text" aria-live="polite">
          {!check.ok && check.error ? check.error : ""}
        </p>
      </div>
    </ActionDialog>
  );
}
