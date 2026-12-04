"use client";

import { useState } from "react";
import { Button, Field, Notice, Sheet, inputClass } from "@/components/ui";
import { api } from "@/lib/client/api";
import {
  COMP_NAME_MAX,
  RACE_MAX,
  RACE_MIN,
  checkCompForm,
  compChanges,
  compFormFrom,
  type CompForm,
} from "@/lib/client/comps-view";
import { useAction } from "@/lib/client/use-action";
import type { CompFormat } from "@/lib/comps/types";
import type { CompDTO } from "@/lib/domain/types";
import { Stepper } from "./stepper";

function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={`flex min-h-12 items-center gap-3 text-base ${disabled ? "opacity-50" : ""}`}>
      <input
        type="checkbox"
        className="size-6 accent-[#f47b20]"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

/**
 * The comp's details. `drawn`: the format, fee and reset final are fixed once drawn, so they are
 * shown but can't be changed.
 */
export function CompFormFields({
  form,
  onChange,
  drawn = false,
  disabled = false,
}: {
  form: CompForm;
  onChange: (f: CompForm) => void;
  drawn?: boolean;
  disabled?: boolean;
}) {
  const set = <K extends keyof CompForm>(key: K, value: CompForm[K]) => onChange({ ...form, [key]: value });
  const fixed = drawn || disabled;
  return (
    <div className="flex flex-col gap-4">
      <Field label="Name">
        <input
          className={inputClass}
          value={form.name}
          maxLength={COMP_NAME_MAX}
          autoComplete="off"
          autoCapitalize="words"
          placeholder="Tuesday 8-ball"
          disabled={disabled}
          onChange={(e) => set("name", e.target.value)}
        />
      </Field>
      <Field label="Starts">
        <input
          className={inputClass}
          type="datetime-local"
          value={form.startsLocal}
          disabled={disabled}
          onChange={(e) => set("startsLocal", e.target.value)}
        />
      </Field>

      <fieldset disabled={fixed}>
        <legend className="mb-1.5 text-sm font-semibold text-muted">Format</legend>
        <div className="grid grid-cols-2 gap-2">
          {(["single", "double"] as const satisfies readonly CompFormat[]).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={form.format === f}
              onClick={() => set("format", f)}
              className={`min-h-12 rounded-xl border px-3 text-base font-semibold transition-colors disabled:opacity-50 ${
                form.format === f ? "border-brand bg-brand text-on-brand" : "border-line bg-surface-2 text-chalk active:bg-line"
              }`}
            >
              {f === "single" ? "Single elimination" : "Double elimination"}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-muted">Race to</span>
          <Stepper label="Race to" value={form.raceTo} min={RACE_MIN} max={RACE_MAX} disabled={disabled} onChange={(n) => set("raceTo", n)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-muted">Final race to</span>
          <Stepper
            label="Final race to"
            value={form.finalRaceTo}
            min={RACE_MIN}
            max={RACE_MAX}
            disabled={disabled}
            onChange={(n) => set("finalRaceTo", n)}
          />
        </div>
      </div>
      {drawn ? <p className="-mt-2 text-sm text-muted">A new race applies to matches not played yet.</p> : null}

      {form.format === "double" ? (
        <Toggle label="Reset final if the losers' side wins the first final" checked={form.gfReset} disabled={fixed} onChange={(v) => set("gfReset", v)} />
      ) : null}

      <Field label="Entry fee" hint={drawn ? undefined : "Blank for a free comp."}>
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            $
          </span>
          <input
            className={`${inputClass} pl-7 tabular-nums`}
            value={form.fee}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            maxLength={8}
            disabled={fixed}
            onChange={(e) => set("fee", e.target.value)}
          />
        </div>
      </Field>

      <Toggle label="Listed on the website" checked={form.listed} disabled={disabled} onChange={(v) => set("listed", v)} />

      {drawn ? <p className="text-sm text-muted">The format, entry fee and reset final are fixed once drawn.</p> : null}
    </div>
  );
}

/** New comp. Answers with the new comp's id. */
export function NewCompSheet({
  initial,
  tz,
  onClose,
  onCreated,
}: {
  initial: CompForm;
  tz: string;
  onClose: () => void;
  onCreated: (compId: string) => void;
}) {
  const { run, pending } = useAction();
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const check = checkCompForm(form, tz);

  const submit = async () => {
    if (!check.ok) return;
    setError(null);
    const r = await run(() => api.compCreate(check.input), { inline: setError, refetch: false });
    if (r) onCreated(r.compId);
  };

  return (
    <Sheet title="New comp" onClose={onClose} locked={pending}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <CompFormFields form={form} onChange={setForm} disabled={pending} />
        {!check.ok && check.error ? <p className="text-sm text-warn">{check.error}</p> : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <div className="grid grid-cols-2 gap-3">
          <Button size="lg" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button size="lg" variant="primary" type="submit" disabled={!check.ok || pending}>
            {pending ? "Saving…" : "Create comp"}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}

/** Edit a comp's details. Only what changed is sent; once drawn, only what may change. */
export function EditCompSheet({
  comp,
  tz,
  onClose,
  onSaved,
}: {
  comp: CompDTO;
  tz: string;
  onClose: () => void;
  onSaved: (dto: CompDTO) => void;
}) {
  const { run, pending } = useAction();
  // The fields are filled from the comp once, when the sheet opens: a refresh behind it never
  // changes what someone is typing.
  const [seed] = useState(comp);
  const [form, setForm] = useState(() => compFormFrom(comp, tz));
  const [error, setError] = useState<string | null>(null);
  const drawn = seed.matches.length > 0;
  const check = checkCompForm(form, tz, seed.startsAt);
  const changes = check.ok ? compChanges(seed, check.input, drawn) : {};
  const changed = Object.keys(changes).length > 0;

  const submit = async () => {
    if (!check.ok || !changed) return;
    setError(null);
    const r = await run(() => api.compUpdate(seed.id, changes), { inline: setError });
    if (r) {
      onSaved(r);
      onClose();
    }
  };

  return (
    <Sheet title="Edit comp" onClose={onClose} locked={pending}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <CompFormFields form={form} onChange={setForm} drawn={drawn} disabled={pending} />
        {!check.ok && check.error ? <p className="text-sm text-warn">{check.error}</p> : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <div className="grid grid-cols-2 gap-3">
          <Button size="lg" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button size="lg" variant="primary" type="submit" disabled={!check.ok || !changed || pending}>
            {pending ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
