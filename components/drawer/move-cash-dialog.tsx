"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Field, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { MOVE_REASON_MAX, checkMovement } from "@/lib/client/drawer";
import type { CashMovementKind } from "@/lib/domain/types";

/** Cash paid into or out of the drawer, other than a sale or a refund. Any staff member can enter it. */
export function MoveCashDialog({
  kind,
  onClose,
  onDone,
}: {
  kind: CashMovementKind;
  onClose: () => void;
  onDone: () => void | Promise<void>;
}) {
  const toast = useToast();
  // One id per entry, kept across retries: a retry after a lost answer can't record it twice.
  const [id] = useState(() => crypto.randomUUID());
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const check = checkMovement(amount, reason);
  const paidIn = kind === "in";

  return (
    <ActionDialog
      title={paidIn ? "Paid in" : "Paid out"}
      description={
        paidIn
          ? "Cash put into the drawer that isn't a sale. A manager can void it if it was a mistake."
          : "Cash taken out of the drawer that isn't a refund. A manager can void it if it was a mistake."
      }
      noReason
      submitLabel={paidIn ? "Record paid in" : "Record paid out"}
      canSubmit={check.ok}
      onClose={onClose}
      onSubmit={async () => {
        if (!check.ok) return;
        await api.payInOut({ id, kind, amountCents: check.amountCents, reason: check.reason });
        toast.show(paidIn ? "Paid in recorded." : "Paid out recorded.", "success");
        await onDone();
      }}
    >
      <Field label="Amount">
        <input
          className={`${inputClass} tabular-nums`}
          inputMode="decimal"
          autoComplete="off"
          autoFocus
          aria-describedby="move-error"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="20.00"
        />
      </Field>
      <Field label="What was it for? (required)" hint={`${reason.length} of ${MOVE_REASON_MAX}`}>
        <textarea
          className={`${inputClass} min-h-20 py-2`}
          maxLength={MOVE_REASON_MAX}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={paidIn ? "Change from the safe" : "Milk and ice from the shop"}
        />
      </Field>
      <p id="move-error" className="-mt-3 min-h-5 text-sm text-danger-text" aria-live="polite">
        {!check.ok && check.error ? check.error : ""}
      </p>
    </ActionDialog>
  );
}
