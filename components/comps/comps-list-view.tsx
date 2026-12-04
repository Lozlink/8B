"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, Notice, Spinner } from "@/components/ui";
import { compStatus, feeText, formatName, newCompForm, splitComps, type CompForm } from "@/lib/client/comps-view";
import { useFloor } from "@/lib/client/floor-context";
import { useCompList } from "@/lib/client/use-comps";
import type { CompSummaryDTO } from "@/lib/domain/types";
import { formatDateTime } from "@/lib/format";
import { NewCompSheet } from "./comp-form";

export function CompsListView() {
  const router = useRouter();
  const { floor } = useFloor();
  const { data, error, refresh } = useCompList();
  const [creating, setCreating] = useState<CompForm | null>(null);
  const tz = floor?.pricing.settings.timezone ?? "Australia/Sydney";

  const { current, past } = data ? splitComps(data) : { current: [], past: [] };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Comps</h1>
        <Button variant="primary" onClick={() => setCreating(newCompForm(new Date().toISOString(), tz))}>
          New comp
        </Button>
      </div>

      {error ? (
        <Notice tone={data ? "warn" : "danger"}>
          <span className="block">{data ? `Couldn't refresh, so this may be out of date. ${error}` : error}</span>
          <Button className="mt-2" onClick={() => void refresh()}>
            Try again
          </Button>
        </Notice>
      ) : null}

      {!data ? (
        error ? null : <Spinner />
      ) : (
        <>
          <section aria-labelledby="comps-current" className="flex flex-col gap-3">
            <h2 id="comps-current" className="text-xl font-semibold">
              Coming up
            </h2>
            {current.length === 0 ? (
              <p className="py-6 text-center text-lg text-muted">No comps coming up.</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {current.map((c) => (
                  <CompRow key={c.id} comp={c} tz={tz} />
                ))}
              </ul>
            )}
          </section>

          {past.length > 0 ? (
            <section aria-labelledby="comps-past" className="flex flex-col gap-3">
              <h2 id="comps-past" className="text-xl font-semibold">
                Recent
              </h2>
              <ul className="flex flex-col gap-3">
                {past.map((c) => (
                  <CompRow key={c.id} comp={c} tz={tz} />
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}

      {creating ? (
        <NewCompSheet
          initial={creating}
          tz={tz}
          onClose={() => setCreating(null)}
          onCreated={(id) => {
            setCreating(null);
            router.push(`/comps/${encodeURIComponent(id)}`);
          }}
        />
      ) : null}
    </div>
  );
}

function CompRow({ comp, tz }: { comp: CompSummaryDTO; tz: string }) {
  const status = compStatus(comp.status);
  return (
    <li>
      <Link
        href={`/comps/${encodeURIComponent(comp.id)}`}
        className="flex min-h-20 flex-col gap-1 rounded-2xl border border-line bg-surface p-4 active:bg-surface-2"
      >
        <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="min-w-0 break-words text-xl font-bold">{comp.name}</span>
          <Badge tone={status.tone}>{status.label}</Badge>
        </span>
        <span className="text-base text-muted">
          {formatDateTime(comp.startsAt, tz)} · {formatName(comp.format)} · {feeText(comp.entryFeeCents)}
        </span>
        <span className="text-base text-muted">
          {comp.winnerName ? `Won by ${comp.winnerName}` : `${comp.playerCount} ${comp.playerCount === 1 ? "player" : "players"}`}
          {comp.status === "cancelled" ? "" : comp.listed ? " · On the website" : " · Not on the website"}
        </span>
      </Link>
    </li>
  );
}
