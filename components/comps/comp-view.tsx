"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { ChargeSheet } from "@/components/charge-sheet";
import { useToast } from "@/components/toast";
import { Badge, Button, Notice, Spinner } from "@/components/ui";
import { ApiError, api } from "@/lib/client/api";
import { canFinish, compStatus, feeText, formatName, isOver } from "@/lib/client/comps-view";
import { useFloor } from "@/lib/client/floor-context";
import { useKeyedAction } from "@/lib/client/use-action";
import { useComp } from "@/lib/client/use-comps";
import type { CompDTO } from "@/lib/domain/types";
import { formatDateTime } from "@/lib/format";
import { BoardSection } from "./board-section";
import { BracketSection } from "./bracket-section";
import { EditCompSheet } from "./comp-form";
import { linkButtonClass } from "./comp-table-card";
import { DrawSection } from "./draw-section";
import { PlayersSection } from "./players-section";
import { PrizesSection } from "./prizes-section";
import type { CompCtx } from "./shared";
import { TablesSection } from "./tables-section";

/**
 * One comp, laid out in the order of the night: details, players, tables, the draw, the board, the
 * bracket, prizes, then finishing. Kept live by the "comps" ping, the floor and a 20 s poll; every
 * action shows the comp it answers with straight away.
 */
export function CompView({ id }: { id: string }) {
  const { floor } = useFloor();
  const live = useComp(id);
  const { accept, refresh } = live;
  const { run, inFlight } = useKeyedAction();
  const [running, setRunning] = useState(0);
  const [billId, setBillId] = useState<string | null>(null);
  const tz = floor?.pricing.settings.timezone ?? "Australia/Sydney";

  const act = useCallback<CompCtx["act"]>(
    async (key, fn, onError) => {
      setRunning((n) => n + 1);
      try {
        const r = await run(key, fn, {
          onError: (e) => {
            if (onError?.(e)) return true;
            // Someone else moved the comp on: show it as it is now.
            if (e instanceof ApiError && e.status === 409) void refresh();
            return false;
          },
        });
        if (r) accept(r);
        return r;
      } finally {
        setRunning((n) => n - 1);
      }
    },
    [run, accept, refresh],
  );

  if (live.notFound) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-10 text-center">
        <p className="text-lg text-muted">There&apos;s no such comp.</p>
        <Link href="/comps" className={linkButtonClass}>
          All comps
        </Link>
      </div>
    );
  }

  const comp = live.data;
  if (!comp) {
    return live.error ? (
      <div className="mx-auto flex max-w-md flex-col gap-3">
        <Notice tone="danger">{live.error}</Notice>
        <Button size="lg" onClick={() => void refresh()}>
          Try again
        </Button>
      </div>
    ) : (
      <Spinner />
    );
  }

  const ctx: CompCtx = { comp, tz, act, inFlight, anyInFlight: running > 0, accept, openBill: setBillId, refresh };
  const drawn = comp.matches.length > 0;
  const over = isOver(comp.status);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <Link href="/comps" className="-my-2 flex min-h-11 items-center gap-1.5 self-start text-base font-semibold text-muted underline-offset-4 active:underline">
        <span aria-hidden>‹</span>All comps
      </Link>

      {live.error ? (
        <Notice tone="warn">
          <span className="block">Couldn&apos;t refresh, so this may be out of date. {live.error}</span>
          <Button className="mt-2" onClick={() => void refresh()}>
            Retry
          </Button>
        </Notice>
      ) : null}

      <Header comp={comp} tz={tz} onSaved={accept} />

      <PlayersSection ctx={ctx} />
      {over ? null : <TablesSection ctx={ctx} />}
      {over ? null : <DrawSection ctx={ctx} />}
      {comp.status === "running" ? <BoardSection ctx={ctx} /> : null}
      {drawn ? <BracketSection ctx={ctx} /> : null}
      {drawn || comp.prizes.length > 0 ? <PrizesSection ctx={ctx} /> : null}
      {over ? null : <EndSection ctx={ctx} />}

      {billId ? (
        <ChargeSheet
          sessionId={billId}
          onClose={() => {
            setBillId(null);
            void refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function Header({ comp, tz, onSaved }: { comp: CompDTO; tz: string; onSaved: (dto: CompDTO) => void }) {
  const [editing, setEditing] = useState(false);
  const status = compStatus(comp.status);
  const over = isOver(comp.status);
  // Finished or called off on another iPad while the edit was open: nothing can change now.
  if (editing && over) setEditing(false);
  const races = `race to ${comp.raceTo}, final race to ${comp.finalRaceTo}`;
  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="break-words text-2xl font-bold">{comp.name}</h1>
          <p className="text-lg text-muted">{formatDateTime(comp.startsAt, tz)}</p>
          <p className="text-base text-muted">
            {formatName(comp.format)}
            {comp.format === "double" && comp.gfReset ? " with reset final" : ""} · {races}
          </p>
          <p className="text-base text-muted">
            {feeText(comp.entryFeeCents)} · {comp.listed ? "On the website" : "Not on the website"}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Badge tone={status.tone}>{status.label}</Badge>
          {over ? null : <Button onClick={() => setEditing(true)}>Edit</Button>}
        </div>
      </div>
      {comp.winnerName ? (
        <Notice tone="success" strong>
          Champion: {comp.winnerName}
        </Notice>
      ) : null}
      {editing ? <EditCompSheet comp={comp} tz={tz} onClose={() => setEditing(false)} onSaved={onSaved} /> : null}
    </header>
  );
}

/** Finish (once there's a champion and nothing is on a table) and Cancel (manager). */
function EndSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  const toast = useToast();
  const [dialog, setDialog] = useState<"finish" | "cancel" | null>(null);
  const finishable = canFinish(comp);
  // Finish only while it can be finished (a match put back on a table closes it).
  if (dialog === "finish" && !finishable) setDialog(null);
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <div className="flex flex-wrap gap-3">
        {finishable ? (
          <Button variant="primary" size="lg" onClick={() => setDialog("finish")}>
            Finish comp
          </Button>
        ) : null}
        <Button variant={finishable ? "ghost" : "secondary"} size="lg" onClick={() => setDialog("cancel")}>
          Cancel comp (manager)
        </Button>
      </div>

      {dialog === "finish" ? (
        <ActionDialog
          title="Finish the comp?"
          description="Every table it holds goes back to normal use."
          noReason
          submitLabel="Finish comp"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            ctx.accept(await api.compFinish(comp.id));
            toast.show("Comp finished", "success");
          }}
        />
      ) : null}

      {dialog === "cancel" ? (
        <ActionDialog
          title={`Call off ${comp.name}?`}
          description="Its tables go back to normal use. Entry fees already paid stay on their bills: refund those the usual way."
          requirePin
          danger
          submitLabel="Call off comp"
          onClose={() => setDialog(null)}
          onSubmit={async ({ pin, reason }) => {
            ctx.accept(await api.compCancel(comp.id, pin, reason));
            toast.show("Comp called off", "success");
          }}
        />
      ) : null}
    </div>
  );
}
