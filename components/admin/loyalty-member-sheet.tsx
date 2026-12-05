"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button, Field, Notice, Sheet, Spinner, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { authRedirect, errorMessage } from "@/lib/client/errors";
import {
  ADJUST_MAX,
  MEMBER_NAME_MAX,
  checkAdjust,
  checkMemberEdit,
  eventLabel,
  signedDelta,
} from "@/lib/client/loyalty-view";
import { useLoad } from "@/lib/client/use-load";
import { progressText } from "@/lib/domain/loyalty";
import type { AdminLoyaltyMemberDTO, LoyaltyEventDTO } from "@/lib/domain/types";
import { formatDateTime } from "@/lib/format";

interface Props {
  memberId: string;
  tz: string;
  onClose: () => void;
  /** After a change: reload the members list. */
  onChanged: () => Promise<void>;
  /** The Admin screen's handler: an expired manager unlock asks for the PIN again. */
  onError: (e: unknown) => boolean;
}

type Dialog = "adjust" | "edit" | "remove" | null;

/** One member: their details, their ledger (newest first), and Adjust, Edit and Remove. */
export function LoyaltyMemberSheet({ memberId, tz, onClose, onChanged, onError }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [data, setData] = useState<{ member: AdminLoyaltyMemberDTO; events: LoyaltyEventDTO[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.adminLoyaltyMember(memberId);
      if (mine !== seq.current) return;
      setData(d);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      if (onError(e)) return;
      const dest = authRedirect(e);
      if (dest) router.replace(dest);
      else setError(errorMessage(e));
    }
  }, [memberId, onError, router]);
  useLoad(load);

  const changed = async (message: string) => {
    toast.show(message, "success");
    await load();
    await onChanged();
  };

  const m = data?.member ?? null;
  // Removed by another manager while a dialog was open: nothing more can be done to them.
  if (dialog && m?.removed) setDialog(null);

  return (
    <Sheet title={m ? m.name : "Member"} onClose={onClose} size="lg">
      {!data || !m ? (
        error ? (
          <div className="flex flex-col gap-3">
            <Notice tone="danger">{error}</Notice>
            <Button size="lg" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : (
          <Spinner />
        )
      ) : (
        <div className="flex flex-col gap-6">
          {error ? <Notice tone="warn">Couldn&apos;t refresh, so this may be out of date. {error}</Notice> : null}
          {m.removed ? (
            <Notice tone="info">
              Removed {formatDateTime(m.removed.at, tz)} by {m.removed.byName}. Reason: {m.removed.reason}
            </Notice>
          ) : null}

          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-base sm:grid-cols-2">
            {m.phoneMasked ? <Fact label="Mobile" value={m.phoneMasked} /> : null}
            <Fact label="Visits" value={progressText(m.balance, m.target)} />
            <Fact label="Rewards ready" value={String(m.rewardsReady)} />
            <Fact label="Rewards used" value={String(m.rewardsUsed)} />
            <Fact label="Last visit" value={m.lastVisitAt ? formatDateTime(m.lastVisitAt, tz) : "None yet"} />
            <Fact label="Joined" value={`${formatDateTime(m.createdAt, tz)} by ${m.createdByName}`} />
          </dl>

          {m.removed ? null : (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setDialog("adjust")}>Adjust visits</Button>
              <Button onClick={() => setDialog("edit")}>Edit</Button>
              <Button variant="danger" onClick={() => setDialog("remove")}>
                Remove
              </Button>
            </div>
          )}

          <section aria-labelledby="member-ledger" className="flex flex-col gap-2">
            <h3 id="member-ledger" className="text-lg font-semibold">
              Visits and rewards
            </h3>
            {data.events.length === 0 ? (
              <p className="text-muted">Nothing yet.</p>
            ) : (
              <ul className="divide-y divide-line rounded-xl border border-line">
                {data.events.map((ev) => (
                  <EventRow key={ev.id} event={ev} tz={tz} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {dialog === "adjust" && m ? (
        <AdjustDialog
          member={m}
          onClose={() => setDialog(null)}
          onError={onError}
          onDone={(delta) => changed(`${delta > 0 ? "Added" : "Took away"} ${Math.abs(delta)} ${Math.abs(delta) === 1 ? "visit" : "visits"}`)}
        />
      ) : null}
      {dialog === "edit" && m ? (
        <EditDialog member={m} onClose={() => setDialog(null)} onError={onError} onDone={() => changed("Member updated")} />
      ) : null}
      {dialog === "remove" && m ? (
        <RemoveDialog member={m} onClose={() => setDialog(null)} onError={onError} onDone={() => changed("Member removed")} />
      ) : null}
    </Sheet>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-sm font-semibold text-muted">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

function EventRow({ event: ev, tz }: { event: LoyaltyEventDTO; tz: string }) {
  const who = [ev.byName, ev.approvedByName ? `approved by ${ev.approvedByName}` : null].filter(Boolean).join(" · ");
  return (
    <li className="flex flex-col gap-0.5 px-4 py-3">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className={ev.reversed ? "text-muted line-through" : "font-semibold"}>
          {eventLabel(ev.kind)}
          {ev.billLabel ? <span className="font-normal text-muted"> · {ev.billLabel}</span> : null}
        </span>
        <span className="flex items-baseline gap-3">
          <span className={`tabular-nums ${ev.reversed ? "text-muted line-through" : "font-semibold"}`}>{signedDelta(ev.delta)}</span>
          <span className="text-sm tabular-nums text-muted">{formatDateTime(ev.at, tz)}</span>
        </span>
      </p>
      {ev.reversed ? <p className="text-sm text-muted">Reversed later</p> : null}
      {who ? <p className="text-sm text-muted">{who}</p> : null}
      {ev.reason ? <p className="text-sm">Reason: {ev.reason}</p> : null}
    </li>
  );
}

interface DialogProps {
  member: AdminLoyaltyMemberDTO;
  onClose: () => void;
  onError: (e: unknown) => boolean;
}

function AdjustDialog({ member, onClose, onError, onDone }: DialogProps & { onDone: (delta: number) => Promise<void> }) {
  const [direction, setDirection] = useState<"add" | "remove">("add");
  const [count, setCount] = useState("");
  const check = checkAdjust(direction, count);
  return (
    <ActionDialog
      title={`Adjust ${member.name}'s visits`}
      description={`Now ${progressText(member.balance, member.target)}.`}
      submitLabel="Adjust"
      canSubmit={check.ok}
      onClose={onClose}
      onError={onError}
      onSubmit={async ({ reason }) => {
        if (!check.ok) return;
        await api.adminLoyaltyAdjust(member.id, check.delta, reason);
        await onDone(check.delta);
      }}
    >
      <div className="flex flex-col gap-4">
        <div role="group" aria-label="Add or take away" className="grid grid-cols-2 gap-2">
          {(["add", "remove"] as const).map((d) => (
            <Button key={d} variant={direction === d ? "primary" : "secondary"} aria-pressed={direction === d} onClick={() => setDirection(d)}>
              {d === "add" ? "Add visits" : "Take away visits"}
            </Button>
          ))}
        </div>
        <Field label="How many" hint={`1 to ${ADJUST_MAX}.`}>
          <input className={`${inputClass} tabular-nums`} inputMode="numeric" value={count} autoComplete="off" onChange={(e) => setCount(e.target.value)} />
        </Field>
        {!check.ok && check.error ? <p className="-mt-2 text-sm text-warn">{check.error}</p> : null}
      </div>
    </ActionDialog>
  );
}

function EditDialog({ member, onClose, onError, onDone }: DialogProps & { onDone: () => Promise<void> }) {
  const [name, setName] = useState(member.name);
  const [phone, setPhone] = useState("");
  const check = checkMemberEdit(member.name, name, phone);
  return (
    <ActionDialog
      title={`Edit ${member.name}`}
      submitLabel="Save"
      canSubmit={check.ok}
      onClose={onClose}
      onError={onError}
      onSubmit={async ({ reason }) => {
        if (!check.ok) return;
        await api.adminLoyaltyEdit(member.id, check.changes, reason);
        await onDone();
      }}
    >
      <div className="flex flex-col gap-4">
        <Field label="First name">
          <input
            className={inputClass}
            value={name}
            maxLength={MEMBER_NAME_MAX}
            autoComplete="off"
            autoCapitalize="words"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="New mobile" hint={member.phoneMasked ? `Leave blank to keep ${member.phoneMasked}.` : undefined}>
          <input
            className={`${inputClass} tabular-nums`}
            type="tel"
            inputMode="tel"
            autoComplete="off"
            value={phone}
            placeholder="0412 345 678"
            onChange={(e) => setPhone(e.target.value)}
          />
        </Field>
        {!check.ok && check.error ? <p className="-mt-2 text-sm text-warn">{check.error}</p> : null}
      </div>
    </ActionDialog>
  );
}

function RemoveDialog({ member, onClose, onError, onDone }: DialogProps & { onDone: () => Promise<void> }) {
  const [sure, setSure] = useState(false);
  return (
    <ActionDialog
      title={`Remove ${member.name}?`}
      description="For a customer who asks to be forgotten. Their number is cleared, their name becomes “Removed” and they come off any unpaid bill. Their past visits stay as counts."
      submitLabel="Remove member"
      danger
      canSubmit={sure}
      onClose={onClose}
      onError={onError}
      onSubmit={async ({ reason }) => {
        await api.adminLoyaltyRemove(member.id, reason);
        await onDone();
      }}
    >
      <label className="flex min-h-14 items-center gap-3 rounded-xl border border-danger bg-bg px-4 text-lg">
        <input type="checkbox" className="size-7 accent-[#c4443b]" checked={sure} onChange={(e) => setSure(e.target.checked)} />
        <span>This can&apos;t be undone</span>
      </label>
    </ActionDialog>
  );
}
