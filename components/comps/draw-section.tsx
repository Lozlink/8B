"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { drawDialogApplies, drawReadiness, feesUnpaidNames, listNames, unpaidNames } from "@/lib/client/comps-view";
import type { CompDTO } from "@/lib/domain/types";
import { CompSection, type CompCtx } from "./shared";

type Dialog = { kind: "unpaid"; names: string[] } | { kind: "redraw" } | { kind: "undo" } | null;

/**
 * The draw: random, from the players who are in. Until the first match starts it can be done again
 * or undone (to add a late player); after that it's fixed and this section goes.
 */
export function DrawSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);
  const drawn = comp.matches.length > 0;
  const ready = drawReadiness(comp);
  const unpaid = unpaidNames(comp);

  // Another iPad can draw, redraw or start a match while a confirm is open. One that no longer
  // applies closes (and stays closed), rather than redrawing a bracket someone else just made.
  if (dialog && !drawDialogApplies(dialog.kind, comp)) setDialog(null);

  if (drawn && !comp.canRedraw) return null;

  /**
   * The first draw. The comp is read again first: if another iPad has drawn it since this screen
   * last looked, drawing now would be a redraw, so it shows that draw instead.
   */
  const firstDraw = async (allowUnpaid: boolean): Promise<CompDTO> => {
    const now = await api.comp(comp.id);
    if (now.matches.length > 0) {
      toast.show("It's just been drawn on another iPad.", "info");
      return now;
    }
    const r = await api.compDraw(comp.id, allowUnpaid);
    toast.show("Drawn", "success");
    return r;
  };

  const draw = () =>
    ctx.act("draw", () => firstDraw(false), (e) => {
      const names = feesUnpaidNames(e);
      if (names === null) return false;
      setDialog({ kind: "unpaid", names });
      return true;
    });

  return (
    <CompSection id="comp-draw" title="Draw">
      {drawn ? (
        <>
          <p className="text-muted">The draw can change until the first match starts.</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={ctx.anyInFlight || !ready.ok} onClick={() => setDialog({ kind: "redraw" })}>
              Redraw
            </Button>
            <Button disabled={ctx.anyInFlight} onClick={() => setDialog({ kind: "undo" })}>
              Undo draw
            </Button>
          </div>
        </>
      ) : (
        <>
          {!ready.ok ? <p className="text-muted">{ready.reason}</p> : null}
          <Button variant="primary" size="lg" className="self-start" disabled={!ready.ok || ctx.anyInFlight} onClick={() => void draw()}>
            {ctx.inFlight("draw") ? "Drawing…" : "Draw"}
          </Button>
        </>
      )}

      {dialog?.kind === "unpaid" ? (
        <ActionDialog
          title="Draw with fees unpaid?"
          description={dialog.names.length > 0 ? unpaidSentence(dialog.names) : "Some players haven't paid."}
          noReason
          submitLabel="Draw anyway"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            ctx.accept(await firstDraw(true));
          }}
        />
      ) : null}

      {dialog?.kind === "redraw" ? (
        <ActionDialog
          title="Redraw?"
          description={`Every match is drawn again at random.${unpaid.length > 0 ? ` ${unpaidSentence(unpaid)}` : ""}`}
          noReason
          submitLabel="Redraw"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            // Who hasn't paid is said here, so this confirm covers it too.
            ctx.accept(await api.compDraw(comp.id, unpaid.length > 0));
            toast.show("Drawn again", "success");
          }}
        />
      ) : null}

      {dialog?.kind === "undo" ? (
        <ActionDialog
          title="Undo the draw?"
          description="Back to taking names, so players can be added."
          noReason
          submitLabel="Undo draw"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            ctx.accept(await api.compUndoDraw(comp.id));
            toast.show("Draw undone", "success");
          }}
        />
      ) : null}
    </CompSection>
  );
}

/** "Sam and Jo haven't paid." */
function unpaidSentence(names: readonly string[]): string {
  return `${listNames(names)} ${names.length === 1 ? "hasn't" : "haven't"} paid.`;
}
