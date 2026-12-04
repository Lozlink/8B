"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button, Field, Notice, Spinner, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import { authRedirect, errorMessage } from "@/lib/client/errors";
import { useFloor } from "@/lib/client/floor-context";
import {
  MIN_MINUTES_MAX,
  REWARD_NAME_MAX,
  VISITS_MAX,
  VISITS_MIN,
  checkSettingsForm,
  sameSettings,
  settingsForm,
  visitsLabel,
} from "@/lib/client/loyalty-view";
import { useLoad } from "@/lib/client/use-load";
import { progressText } from "@/lib/domain/loyalty";
import type { AdminLoyaltyDTO, AdminLoyaltyMemberDTO, LoyaltySettingsDTO, LoyaltyWatchRowDTO } from "@/lib/domain/types";
import { formatDateTime } from "@/lib/format";
import { LoyaltyMemberSheet } from "./loyalty-member-sheet";
import type { TabProps } from "./shared";

const SEARCH_WAIT_MS = 300;

/** Admin → Loyalty: the settings, the watch list, and the members (search, ledger, adjust, edit, remove). */
export function LoyaltyTab({ state, onError }: TabProps) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<AdminLoyaltyDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const tz = state.settings.timezone;

  // The search goes to the server a moment after typing stops.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(t);
  }, [q]);

  // Only the newest request may apply, so an older search can't replace a newer one.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.adminLoyalty(query || undefined);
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
  }, [query, onError, router]);
  useLoad(load);

  if (!data) {
    return error ? (
      <div className="flex max-w-md flex-col gap-3">
        <Notice tone="danger">{error}</Notice>
        <Button size="lg" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    ) : (
      <Spinner />
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {error ? <Notice tone="warn">Couldn&apos;t refresh, so this may be out of date. {error}</Notice> : null}

      <div className="grid items-start gap-8 lg:grid-cols-2">
        <SettingsForm key={JSON.stringify(data.settings)} settings={data.settings} onSaved={load} onError={onError} />
        <WatchList watch={data.watch} onOpen={setOpenId} />
      </div>

      <section aria-labelledby="loyalty-members" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="loyalty-members" className="text-xl font-semibold">
            Members
          </h2>
          <span className="text-muted">{data.memberCount === 1 ? "1 member" : `${data.memberCount} members`}</span>
        </div>
        <Field label="Search">
          <input
            className={inputClass}
            type="search"
            value={q}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Name or last 3 digits"
            onChange={(e) => setQ(e.target.value)}
          />
        </Field>
        {data.members.length === 0 ? (
          <p className="py-6 text-center text-lg text-muted">{query ? "No members match." : "No members yet."}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {data.members.map((m) => (
              <MemberRow key={m.id} member={m} tz={tz} onOpen={() => setOpenId(m.id)} />
            ))}
          </ul>
        )}
        {data.members.length >= 100 ? <p className="text-sm text-muted">Showing the first 100. Search to find others.</p> : null}
      </section>

      {openId ? (
        <LoyaltyMemberSheet memberId={openId} tz={tz} onClose={() => setOpenId(null)} onChanged={load} onError={onError} />
      ) : null}
    </div>
  );
}

function MemberRow({ member: m, tz, onOpen }: { member: AdminLoyaltyMemberDTO; tz: string; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-16 w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-2xl border border-line bg-surface px-4 py-3 text-left active:bg-surface-2"
      >
        <span className="flex min-w-0 flex-col">
          <span className="break-words text-lg font-semibold">
            {m.name}
            {m.phoneMasked ? <span className="ml-2 text-base font-normal tabular-nums text-muted">{m.phoneMasked}</span> : null}
          </span>
          <span className="text-sm text-muted">
            {m.rewardsUsed === 1 ? "1 reward used" : `${m.rewardsUsed} rewards used`}
            {" · "}
            {m.lastVisitAt ? `last visit ${formatDateTime(m.lastVisitAt, tz)}` : "no visits yet"}
            {" · "}added by {m.createdByName}
          </span>
        </span>
        <span className="shrink-0 text-lg tabular-nums">
          {m.removed ? <span className="text-muted">Removed</span> : progressText(m.balance, m.target)}
        </span>
      </button>
    </li>
  );
}

function SettingsForm({
  settings,
  onSaved,
  onError,
}: {
  settings: LoyaltySettingsDTO;
  onSaved: () => Promise<void>;
  onError: (e: unknown) => boolean;
}) {
  const toast = useToast();
  const { refetch } = useFloor();
  const [form, setForm] = useState(() => settingsForm(settings));
  const [open, setOpen] = useState(false);
  const check = checkSettingsForm(form);
  const dirty = !check.ok || !sameSettings(check.settings, settings);

  return (
    <section aria-labelledby="loyalty-settings" className="flex flex-col gap-4">
      <h2 id="loyalty-settings" className="text-xl font-semibold">
        Settings
      </h2>

      <fieldset>
        <legend className="mb-1.5 text-sm font-semibold text-muted">Loyalty</legend>
        <div className="grid grid-cols-2 gap-2">
          {[true, false].map((on) => (
            <Button key={String(on)} variant={form.on === on ? "primary" : "secondary"} aria-pressed={form.on === on} onClick={() => setForm({ ...form, on })}>
              {on ? "On" : "Off"}
            </Button>
          ))}
        </div>
      </fieldset>

      <Field label="Visits per reward" hint={`${VISITS_MIN} to ${VISITS_MAX}.`}>
        <input className={inputClass} inputMode="numeric" value={form.visits} onChange={(e) => setForm({ ...form, visits: e.target.value })} />
      </Field>
      <Field label="Minimum billed minutes for a visit" hint={`0 to ${MIN_MINUTES_MAX}.`}>
        <input className={inputClass} inputMode="numeric" value={form.minMinutes} onChange={(e) => setForm({ ...form, minMinutes: e.target.value })} />
      </Field>
      <Field label="Reward name" hint="Goes on the bill as the discount's name.">
        <input
          className={inputClass}
          maxLength={REWARD_NAME_MAX}
          autoCapitalize="sentences"
          value={form.rewardName}
          onChange={(e) => setForm({ ...form, rewardName: e.target.value })}
        />
      </Field>
      <Field label="Reward value">
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            $
          </span>
          <input
            className={`${inputClass} pl-7 tabular-nums`}
            inputMode="decimal"
            maxLength={8}
            value={form.rewardValue}
            onChange={(e) => setForm({ ...form, rewardValue: e.target.value })}
          />
        </div>
      </Field>

      {!check.ok ? (
        <p role="alert" className="text-sm text-warn">
          {check.error}
        </p>
      ) : null}
      <Button variant="primary" size="lg" disabled={!check.ok || !dirty} onClick={() => setOpen(true)}>
        Save settings
      </Button>

      {open && check.ok ? (
        <ActionDialog
          title="Save loyalty settings"
          description="They apply from now on. Nobody's visits change."
          submitLabel="Save"
          onClose={() => setOpen(false)}
          onError={onError}
          onSubmit={async ({ reason }) => {
            await api.adminLoyaltySettings(check.settings, reason);
            toast.show("Loyalty settings saved", "success");
            void refetch();
            await onSaved();
          }}
        />
      ) : null}
    </section>
  );
}

function WatchList({ watch, onOpen }: { watch: LoyaltyWatchRowDTO[]; onOpen: (memberId: string) => void }) {
  return (
    <section aria-labelledby="loyalty-watch" className="flex flex-col gap-4">
      <h2 id="loyalty-watch" className="text-xl font-semibold">
        Watch list
      </h2>
      <p className="text-sm text-muted">
        Visits each staff member counted in the last 30 days. A member who got 5 or more of them from one person is flagged.
      </p>
      {watch.length === 0 ? (
        <p className="text-muted">No visits in the last 30 days.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {watch.map((w) => (
            <li
              key={w.staffId}
              className={`flex flex-col gap-2 rounded-2xl border bg-surface p-4 ${w.flagged.length > 0 ? "border-[#c18a22]" : "border-line"}`}
            >
              <p className="flex flex-wrap items-baseline justify-between gap-3">
                <span className="text-lg font-semibold">{w.staffName}</span>
                <span className="tabular-nums">{visitsLabel(w.visits)}</span>
              </p>
              {w.flagged.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <p className="font-semibold text-warn">Flagged</p>
                  <ul className="flex flex-col gap-1">
                    {w.flagged.map((f) => (
                      <li key={f.memberId}>
                        <button
                          type="button"
                          onClick={() => onOpen(f.memberId)}
                          className="min-h-11 text-left underline underline-offset-4"
                        >
                          {f.memberName}: {visitsLabel(f.visits)} from {w.staffName}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
