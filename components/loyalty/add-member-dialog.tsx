"use client";

import { useState } from "react";
import { PinPad } from "@/components/pin-pad";
import { Button, Field, Notice, Sheet, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useFloor } from "@/lib/client/floor-context";
import {
  COUNTED_TODAY_NOTE,
  MEMBER_NAME_MAX,
  checkMemberName,
  cleanPhoneDigits,
  groupPhoneTyping,
  phoneMaxDigits,
} from "@/lib/client/loyalty-view";
import { useAction } from "@/lib/client/use-action";
import { useScanHandler } from "@/lib/client/use-scan-handler";
import { formatAuMobile, normalizeAuMobile, progressText } from "@/lib/domain/loyalty";
import type { LoyaltyMemberDTO } from "@/lib/domain/types";

type Step = { t: "phone" } | { t: "found"; phone: string; member: LoyaltyMemberDTO } | { t: "new"; phone: string };

interface Props {
  sessionId: string;
  onClose: () => void;
  /** After the member is on the bill, before the dialog closes. */
  onAttached: (memberName: string) => void | Promise<void>;
}

/**
 * Puts a loyalty member on a table's bill: type the mobile on the pad, then attach the member it
 * belongs to, or join a new one with a first name.
 */
export function AddMemberDialog({ sessionId, onClose, onAttached }: Props) {
  const { floor } = useFloor();
  const { run, pending } = useAction();
  const [digits, setDigits] = useState("");
  const [step, setStep] = useState<Step>({ t: "phone" });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  // A barcode scan must not add an item to the bill behind this.
  useScanHandler(() => undefined, true);

  const phone = normalizeAuMobile(digits);
  const full = digits.length >= phoneMaxDigits(digits);
  const nameCheck = checkMemberName(name);
  const rewardName = floor?.loyalty.rewardName ?? "Reward";

  const lookup = async () => {
    if (!phone) return;
    setError(null);
    const r = await run(() => api.loyaltyLookup(phone), { inline: setError, refetch: false });
    if (!r) return;
    setStep(r.member ? { t: "found", phone, member: r.member } : { t: "new", phone });
  };

  const attach = async (who: { memberId: string } | { phone: string; name: string }) => {
    setError(null);
    const r = await run(() => api.loyaltyAttach(sessionId, who), { inline: setError });
    if (!r) return;
    await onAttached(r.loyalty.member.name);
    onClose();
  };

  const back = () => {
    setError(null);
    setStep({ t: "phone" });
  };

  const title = step.t === "new" ? "New member" : "Add a member";

  return (
    <Sheet title={title} onClose={onClose} raised locked={pending}>
      <div className="flex flex-col gap-5">
        {step.t === "phone" ? (
          <>
            <div className="flex flex-col items-center gap-1">
              <p id="member-phone-label" className="text-sm font-semibold text-muted">
                Mobile number
              </p>
              <output
                aria-labelledby="member-phone-label"
                aria-live="polite"
                className="flex min-h-14 items-center text-4xl font-semibold tabular-nums tracking-wide"
              >
                {digits ? groupPhoneTyping(digits) : <span className="text-muted">04</span>}
              </output>
              <p className="min-h-6 text-sm text-warn" aria-live="polite">
                {full && !phone ? "That isn't an Australian mobile." : ""}
              </p>
            </div>
            <PinPad
              compact
              value={digits}
              maxLength={phoneMaxDigits(digits)}
              disabled={pending}
              onChange={(v) => {
                setDigits(cleanPhoneDigits(v));
                setError(null);
              }}
            />
            {error ? <Notice tone="danger">{error}</Notice> : null}
            <div className="grid grid-cols-2 gap-3">
              <Button size="lg" onClick={onClose} disabled={pending}>
                Cancel
              </Button>
              <Button size="lg" variant="primary" disabled={!phone || pending} onClick={() => void lookup()}>
                {pending ? "Looking up…" : "Look up"}
              </Button>
            </div>
          </>
        ) : step.t === "found" ? (
          <>
            <div className="flex flex-col gap-1 rounded-xl border border-line bg-bg p-4">
              <p className="break-words text-2xl font-semibold">{step.member.name}</p>
              <p className="tabular-nums text-muted">{step.member.phoneMasked}</p>
              <p className="mt-1 text-lg">
                Visits <span className="tabular-nums">{progressText(step.member.balance, step.member.target)}</span>
              </p>
              {step.member.rewardsReady > 0 ? <p className="font-semibold text-accent">{rewardName} ready</p> : null}
              {step.member.countedToday ? <p className="text-sm text-muted">{COUNTED_TODAY_NOTE}</p> : null}
            </div>
            {error ? <Notice tone="danger">{error}</Notice> : null}
            <div className="grid grid-cols-2 gap-3">
              <Button size="lg" onClick={back} disabled={pending}>
                Back
              </Button>
              <Button size="lg" variant="primary" disabled={pending} onClick={() => void attach({ memberId: step.member.id })}>
                {pending ? "Attaching…" : "Attach"}
              </Button>
            </div>
          </>
        ) : (
          <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
              e.preventDefault();
              if (nameCheck.ok && !pending) void attach({ phone: step.phone, name: nameCheck.name });
            }}
          >
            <p className="text-lg">
              No member has <span className="font-semibold tabular-nums">{formatAuMobile(step.phone)}</span>.
            </p>
            <Field label="First name">
              <input
                className={inputClass}
                value={name}
                maxLength={MEMBER_NAME_MAX}
                autoFocus
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="words"
                spellCheck={false}
                enterKeyHint="done"
                disabled={pending}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
            </Field>
            {!nameCheck.ok && nameCheck.error ? <p className="text-sm text-warn">{nameCheck.error}</p> : null}
            {error ? <Notice tone="danger">{error}</Notice> : null}
            <div className="grid grid-cols-2 gap-3">
              <Button size="lg" onClick={back} disabled={pending}>
                Back
              </Button>
              <Button size="lg" variant="primary" type="submit" disabled={!nameCheck.ok || pending}>
                {pending ? "Joining…" : "Join and attach"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Sheet>
  );
}
