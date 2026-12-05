"use client";

import { discountRowLabel, minus, PAID_SEPARATELY_LABEL, type BillView } from "@/lib/client/bill-view";
import { billedLine, combinedName } from "@/lib/client/combine-view";
import type { CombinedBillDTO } from "@/lib/domain/types";
import { formatCents } from "@/lib/pricing";

/**
 * The lines that sit between a bill's items and its total: the bills put on it, the discount, and
 * the part paid separately. In that order, because the discount comes off the whole bill, the bills
 * put on it included, so every line above it is something it applies to. Renders list rows, so it
 * goes inside the same <ul> as the table time and item rows. While the table is still running the
 * discount is an estimate and says so, like the running total.
 */
export function AdjustmentRows({ bill, combined = [], rowClass }: { bill: BillView; combined?: readonly CombinedBillDTO[]; rowClass: string }) {
  if (!bill.discount && bill.splitOffCents <= 0 && combined.length === 0) return null;
  return (
    <>
      {combined.map((c) => {
        const billed = billedLine(c);
        return (
          <li key={c.id} className={rowClass}>
            <span className="min-w-0 break-words">
              {combinedName(c)}
              {billed ? <span className="text-muted"> · {billed}</span> : null}
            </span>
            <span className="shrink-0 tabular-nums">{formatCents(c.amountCents)}</span>
          </li>
        );
      })}
      {bill.discount ? (
        <li className={rowClass}>
          <span className="min-w-0 break-words">{discountRowLabel(bill.discount)}</span>
          <span className="shrink-0 tabular-nums">
            {minus(bill.discountCents)}
            {bill.estimate ? <span className="text-muted"> est.</span> : null}
          </span>
        </li>
      ) : null}
      {bill.splitOffCents > 0 ? (
        <li className={rowClass}>
          <span>{PAID_SEPARATELY_LABEL}</span>
          <span className="shrink-0 tabular-nums">{minus(bill.splitOffCents)}</span>
        </li>
      ) : null}
    </>
  );
}
