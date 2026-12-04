"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button, Notice } from "@/components/ui";
import { api } from "@/lib/client/api";
import { discountLockedReason } from "@/lib/client/bill-view";
import { useFloor } from "@/lib/client/floor-context";
import { discountPresentName, rewardsRow } from "@/lib/client/loyalty-view";
import { useAction } from "@/lib/client/use-action";
import { isCheckoutLive } from "@/lib/domain/machine";
import type { SessionDTO } from "@/lib/domain/types";
import { AddMemberDialog } from "./add-member-dialog";

interface Props {
  session: SessionDTO;
  /** Reloads the open sheet's detail. The floor is refetched by the request itself. */
  reload: () => Promise<void>;
  /** The sheet is mid-action: hold the buttons. */
  busy?: boolean;
}

/**
 * The loyalty member on a table's bill: add one, take them off, use their reward. Shown only while
 * loyalty is on and the table's bill is open. Sits just above the discount, which says why a
 * reward can't go on (a card request is live, the bill has been split).
 */
export function RewardsRow({ session, reload, busy = false }: Props) {
  const toast = useToast();
  const { floor, offline } = useFloor();
  const { run, pending } = useAction();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [replaceName, setReplaceName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settings = floor?.loyalty ?? null;
  const view = rewardsRow(session, settings);
  if (view.kind === "hidden" || !settings) return null;

  const off = busy || pending || offline;
  const cardLive = session.status === "awaiting_payment" && isCheckoutLive(session.checkout?.status);
  const rewardBlocked = cardLive || discountLockedReason(session) !== null;

  const applyReward = async () => {
    setError(null);
    const done = await run(
      async () => {
        await api.loyaltyUseReward(session.id, false);
        await reload();
        return true as const;
      },
      {
        inline: setError,
        onError: (e) => {
          const name = discountPresentName(e);
          if (name === null) return false;
          setReplaceName(name);
          return true;
        },
      },
    );
    if (done) toast.show(`${settings.rewardName} added`, "success");
  };

  return (
    <section aria-label="Rewards" className="flex flex-col gap-3 rounded-xl border border-line px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-muted">Rewards</p>
          {view.kind === "empty" ? (
            <p className="text-base text-muted">No member on this bill</p>
          ) : (
            <>
              <p className="break-words text-lg font-semibold">{view.title}</p>
              {view.onBill ? <p className="text-base">{view.onBill}</p> : null}
              {view.countedToday ? <p className="text-sm text-muted">{view.countedToday}</p> : null}
            </>
          )}
        </div>
        {view.kind === "empty" ? (
          <Button
            disabled={off}
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
            aria-label="Add a loyalty member to this bill"
          >
            Add
          </Button>
        ) : (
          <Button
            disabled={off}
            onClick={() => {
              setError(null);
              setRemoving(true);
            }}
            aria-label={`Remove ${view.memberName} from this bill`}
          >
            Remove
          </Button>
        )}
      </div>

      {view.kind === "member" && view.ready ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <p className="font-semibold text-accent">{view.ready}</p>
          <Button variant="primary" disabled={off || rewardBlocked} onClick={() => void applyReward()}>
            {pending ? "Adding…" : "Use it"}
          </Button>
        </div>
      ) : null}

      {error ? <Notice tone="danger">{error}</Notice> : null}

      {adding ? (
        <AddMemberDialog
          sessionId={session.id}
          onClose={() => setAdding(false)}
          onAttached={async (name) => {
            toast.show(`${name} added to the bill`, "success");
            await reload();
          }}
        />
      ) : null}

      {removing && view.kind === "member" ? (
        <ActionDialog
          title={`Take ${view.memberName} off this bill?`}
          description={view.onBill ? `The ${settings.rewardName} comes off too, and goes back to them.` : "This bill won't count as a visit for them."}
          noReason
          submitLabel="Take off"
          onClose={() => setRemoving(false)}
          onSubmit={async () => {
            await api.loyaltyDetach(session.id);
            toast.show(`${view.memberName} taken off the bill`, "success");
            await reload();
          }}
        />
      ) : null}

      {replaceName !== null ? (
        <ActionDialog
          title={`Replace ${replaceName}?`}
          description={`The ${settings.rewardName} goes on instead.`}
          noReason
          submitLabel="Replace"
          onClose={() => setReplaceName(null)}
          onSubmit={async () => {
            await api.loyaltyUseReward(session.id, true);
            toast.show(`${settings.rewardName} added`, "success");
            await reload();
          }}
        />
      ) : null}
    </section>
  );
}
