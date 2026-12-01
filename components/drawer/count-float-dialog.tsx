"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Field, inputClass } from "@/components/ui";
import { ApiError, api } from "@/lib/client/api";
import { FLOAT_NOTE_MAX, checkFloatCount } from "@/lib/client/drawer";
import { centsToField } from "@/lib/client/money";

/**
 * Counting the float into the drawer, which opens the business day.
 * `first`: any staff member, for the day running now. `recount`: a manager's PIN and a reason, for a
 * day already counted (`date` names which one).
 */
export function CountFloatDialog({
  mode,
  startCents,
  date,
  onClose,
  onDone,
}: {
  mode: "first" | "recount";
  /** What the field starts with: the suggested float, or the float that stands when recounting. */
  startCents: number;
  /** The business day being recounted. Left out for the first count: it is always the day running now. */
  date?: string;
  onClose: () => void;
  /** Called after the count is saved or found to be there already: look at the day again. */
  onDone: () => void | Promise<void>;
}) {
  const toast = useToast();
  const [amount, setAmount] = useState(() => centsToField(startCents));
  const [note, setNote] = useState("");
  const check = checkFloatCount(amount, note);
  const recount = mode === "recount";

  return (
    <ActionDialog
      title={recount ? "Recount the float" : "Count the float"}
      description={
        recount
          ? "The float was counted already. Count it again, say why, and a manager enters their PIN. The first count stays on record."
          : "Count the cash in the drawer before the first sale. Notes and coins, in dollars."
      }
      requirePin={recount}
      noReason={!recount}
      submitLabel={recount ? "Save recount" : "Save float"}
      canSubmit={check.ok}
      onClose={onClose}
      onError={(e) => {
        // Another iPad counted it first: nothing is lost, the day is open.
        if (e instanceof ApiError && e.status === 409 && e.code === "already_open" && !recount) {
          toast.show("The float has just been counted on another iPad.", "info");
          onClose();
          void onDone();
          return true;
        }
        return false;
      }}
      onSubmit={async ({ pin, reason }) => {
        if (!check.ok) return;
        await api.countFloat({
          ...(date ? { date } : {}),
          floatCents: check.floatCents,
          ...(check.note ? { note: check.note } : {}),
          ...(recount ? { managerPin: pin, reason } : {}),
        });
        toast.show(recount ? "Float recounted." : "Float counted.", "success");
        await onDone();
      }}
    >
      <Field label="Float in the drawer">
        <input
          className={`${inputClass} tabular-nums`}
          inputMode="decimal"
          autoComplete="off"
          autoFocus
          aria-describedby="float-error"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="200.00"
        />
      </Field>
      <p id="float-error" className="-mt-3 min-h-5 text-sm text-danger-text" aria-live="polite">
        {!check.ok && check.error ? check.error : ""}
      </p>
      <Field label="Note (optional)" hint={`${note.length} of ${FLOAT_NOTE_MAX}`}>
        <textarea
          className={`${inputClass} min-h-20 py-2`}
          maxLength={FLOAT_NOTE_MAX}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Anything odd about the drawer"
        />
      </Field>
    </ActionDialog>
  );
}
