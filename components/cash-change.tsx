"use client";

import { Button, inputClass } from "@/components/ui";
import { checkTender, tenderLabel, tenderSuggestions, type TenderCheck } from "@/lib/client/cash-tender";
import { centsToField } from "@/lib/client/money";
import { formatCents } from "@/lib/pricing";

interface Props {
  /** What is being collected: the bill rounded for cash. */
  dueCents: number;
  /** What is in the field. The sheet holds it, so the change is still known once the bill is paid. */
  value: string;
  onChange: (text: string) => void;
  disabled?: boolean;
}

/**
 * The change on a cash payment: tap or type what the customer handed over. Optional, and only on
 * this screen: left empty, cash is taken as before.
 */
export function CashChange({ dueCents, value, onChange, disabled = false }: Props) {
  const check = checkTender(value, dueCents);
  const given = check.state === "ok" || check.state === "short" ? check.givenCents : null;
  const quick = [
    { cents: dueCents, label: "Exact" },
    ...tenderSuggestions(dueCents).map((cents) => ({ cents, label: tenderLabel(cents) })),
  ];

  return (
    <section aria-label="Change" className="flex flex-col gap-3 rounded-2xl border border-line bg-bg p-4">
      <h3 className="text-sm font-semibold text-muted">Cash handed over</h3>

      <div role="group" aria-label="Cash handed over" className="grid grid-cols-3 gap-2">
        {quick.map((q) => (
          <button
            key={q.cents}
            type="button"
            aria-pressed={given === q.cents}
            disabled={disabled}
            onClick={() => onChange(centsToField(q.cents))}
            className={`min-h-14 rounded-xl border px-2 text-xl font-semibold tabular-nums transition-colors disabled:opacity-45 ${
              given === q.cents ? "border-brand bg-brand text-on-brand" : "border-line bg-surface-2 text-chalk active:bg-line"
            }`}
          >
            {q.label}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            $
          </span>
          <input
            aria-label="Another amount, in dollars"
            aria-describedby="cash-change-result"
            className={`${inputClass} pl-7 tabular-nums`}
            value={value}
            maxLength={10}
            inputMode="decimal"
            autoComplete="off"
            enterKeyHint="done"
            placeholder="Another amount"
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              // No form to submit here: Done just puts the keyboard away.
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </div>
        <Button disabled={disabled || value === ""} onClick={() => onChange("")}>
          Clear
        </Button>
      </div>

      <div
        id="cash-change-result"
        aria-live="polite"
        className="flex min-h-24 flex-col items-center justify-center border-t border-line pt-3 text-center"
      >
        <Result check={check} />
      </div>
    </section>
  );
}

function Result({ check }: { check: TenderCheck }) {
  if (check.state === "empty") {
    return <p className="text-base text-muted">Tap what the customer handed over to see the change.</p>;
  }
  if (check.state === "invalid") {
    return <p className="text-base text-danger-text">{check.error}</p>;
  }
  if (check.state === "short") {
    return (
      <>
        <p className="text-4xl font-bold tabular-nums text-danger-text">{formatCents(check.shortCents)} short</p>
        <p className="mt-1 text-base text-muted">Take the rest, or clear the amount to carry on.</p>
      </>
    );
  }
  if (check.changeCents === 0) {
    return <p className="text-3xl font-bold">No change</p>;
  }
  return (
    <>
      <p className="text-lg font-semibold text-muted">Change to give</p>
      <p className="text-5xl font-bold tabular-nums text-brand">{formatCents(check.changeCents)}</p>
    </>
  );
}
