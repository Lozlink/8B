"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/toast";
import { Button, Notice, Sheet, Spinner } from "@/components/ui";
import { api, ApiError } from "@/lib/client/api";
import { billTitle } from "@/lib/client/bill-view";
import { addedMessage, billedLine, canOfferCombine, canTakeOff, combineCandidates, combinedIntoLine, combinedName } from "@/lib/client/combine-view";
import { authRedirect, errorMessage } from "@/lib/client/errors";
import { useAction } from "@/lib/client/use-action";
import { useLoad } from "@/lib/client/use-load";
import type { SessionDTO } from "@/lib/domain/types";
import { formatCents } from "@/lib/pricing";

// ---------------------------------------------------------------------------
// Adding a bill
// ---------------------------------------------------------------------------

interface CombineButtonProps {
  session: SessionDTO;
  /** Something else is going on (a request, a cash handoff, stale figures): don't open the list. */
  disabled: boolean;
  /** A bill was added (or the list showed the bill had moved on): reload the sheet. */
  onChanged: () => Promise<void>;
}

/** "Add another bill" on the charge sheet's choose step. Nothing when this bill can't take another. */
export function CombineButton({ session, disabled, onChanged }: CombineButtonProps) {
  const [open, setOpen] = useState(false);
  if (!canOfferCombine(session)) return null;
  return (
    <>
      <Button size="lg" disabled={disabled} onClick={() => setOpen(true)}>
        Add another bill
      </Button>
      {open ? <CombineSheet session={session} onClose={() => setOpen(false)} onChanged={onChanged} /> : null}
    </>
  );
}

function CombineSheet({ session, onClose, onChanged }: { session: SessionDTO; onClose: () => void; onChanged: () => Promise<void> }) {
  const router = useRouter();
  const toast = useToast();
  const { run, pending } = useAction();
  const [unpaid, setUnpaid] = useState<SessionDTO[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The Unpaid list holds every bill awaiting payment, on a table or off it.
  const load = useCallback(async () => {
    try {
      const r = await api.unpaid();
      setUnpaid(r.sessions);
      setLoadError(null);
    } catch (e) {
      const dest = authRedirect(e);
      if (dest) router.replace(dest);
      else setLoadError(errorMessage(e));
    }
  }, [router]);
  useLoad(load);

  const add = async (other: SessionDTO) => {
    setError(null);
    const done = await run(
      async () => {
        await api.combine(session.id, other.id);
        return true as const;
      },
      {
        inline: setError,
        onError: (e) => {
          // A timeout: it may still have gone through. Don't leave the sheet open for a second try.
          if (e instanceof ApiError && e.status === 0) {
            toast.show(errorMessage(e), "error");
            onClose();
            void onChanged();
            return true;
          }
          return false;
        },
      },
    );
    if (done) {
      toast.show(addedMessage(other), "success");
      onClose();
      await onChanged();
    } else {
      // Refused: the other bill may have been paid or changed meanwhile. Show the list as it is now.
      void load();
    }
  };

  const options = unpaid ? combineCandidates(session, unpaid) : [];

  return (
    <Sheet title="Add another bill" onClose={onClose} raised locked={pending}>
      <div className="flex flex-col gap-4">
        {loadError ? <Notice tone="danger">{loadError}</Notice> : null}
        {!unpaid ? (
          loadError ? (
            <Button size="lg" onClick={() => void load()}>
              Try again
            </Button>
          ) : (
            <Spinner />
          )
        ) : options.length === 0 ? (
          <p className="py-6 text-center text-lg text-muted">There are no other unpaid bills.</p>
        ) : (
          <>
            <p className="text-lg">
              Choose a bill to put on {billTitle(session)}.
            </p>
            <ul className="divide-y divide-line rounded-xl border border-line">
              {options.map((o) => {
                const billed = billedLine(o);
                return (
                  <li key={o.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
                    <div className="min-w-0">
                      <p className="break-words font-semibold">{billTitle(o)}</p>
                      <p className="text-base text-muted tabular-nums">
                        {billed ? `${billed} · ` : ""}
                        {formatCents(o.totalCents ?? 0)}
                      </p>
                    </div>
                    <Button variant="primary" disabled={pending} aria-label={`Add ${billTitle(o)}, ${formatCents(o.totalCents ?? 0)}`} onClick={() => void add(o)}>
                      Add
                    </Button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <Button size="lg" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// The bills on a bill
// ---------------------------------------------------------------------------

interface CombinedPanelProps {
  session: SessionDTO;
  /** Something else is going on: don't take bills off meanwhile. */
  disabled?: boolean;
  /** Opens one of the bills in this same sheet, to see what is on it. Left out where the sheet can't. */
  onOpen?: (id: string) => void;
  /** A bill was taken off: reload the sheet. */
  onChanged: () => Promise<void>;
}

/**
 * The bills put on this one: each with its amount, a way to look at it and, while this bill is
 * unpaid, a way to take it back off. Once this bill is paid they stay listed, to look at only.
 */
export function CombinedPanel({ session, disabled = false, onOpen, onChanged }: CombinedPanelProps) {
  const toast = useToast();
  const { run, pending } = useAction();
  const unpaid = session.status === "awaiting_payment";
  if ((!unpaid && session.status !== "paid") || session.combined.length === 0) return null;
  // A paid bill's others have nothing to do but be opened: no list without a way to.
  if (!unpaid && !onOpen) return null;
  const takeable = canTakeOff(session);

  const takeOff = async (id: string, name: string) => {
    const done = await run(async () => {
      await api.uncombine(id);
      return true as const;
    });
    if (done) {
      toast.show(`${name} taken off`, "success");
      await onChanged();
    }
  };

  return (
    <section aria-label="Bills on this one" className="flex flex-col gap-2">
      <h3 className="text-lg font-semibold">On this bill</h3>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {session.combined.map((c) => {
          const name = combinedName(c);
          const billed = billedLine(c);
          return (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
              <div className="min-w-0">
                <p className="break-words font-semibold">{name}</p>
                <p className="text-base text-muted tabular-nums">
                  {billed ? `${billed} · ` : ""}
                  {formatCents(c.amountCents)}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {onOpen ? (
                  <Button disabled={disabled || pending} aria-label={`Open ${name}`} onClick={() => onOpen(c.id)}>
                    Open
                  </Button>
                ) : null}
                {takeable ? (
                  <Button disabled={disabled || pending} aria-label={`Take ${name} off, ${formatCents(c.amountCents)}`} onClick={() => void takeOff(c.id, name)}>
                    Take off
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {unpaid && !takeable ? <p className="text-sm text-muted">Cancel the card request before taking a bill off.</p> : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// A bill that is on another bill
// ---------------------------------------------------------------------------

interface CombinedIntoProps {
  session: SessionDTO;
  disabled?: boolean;
  /** Opens the bill this one is on, in this same sheet. Left out where the sheet can't. */
  onOpen?: (id: string) => void;
  /** The bill was taken back off: reload the sheet. */
  onChanged: () => Promise<void>;
}

/** On a bill that is on another one: where it is, a way to that bill, and while unpaid a way to take it back off. */
export function CombinedIntoSection({ session, disabled = false, onOpen, onChanged }: CombinedIntoProps) {
  const toast = useToast();
  const { run, pending } = useAction();
  const [error, setError] = useState<string | null>(null);
  const line = combinedIntoLine(session);
  const into = session.combinedInto;
  if (!line) return null;

  const takeBack = async () => {
    setError(null);
    const done = await run(
      async () => {
        await api.uncombine(session.id);
        return true as const;
      },
      { inline: setError },
    );
    if (done) {
      toast.show("Taken back off", "success");
      await onChanged();
    }
  };

  return (
    <section aria-label="On another bill" className="flex flex-col gap-3 rounded-xl border border-line px-4 py-3">
      <p className="break-words text-lg font-semibold">{line}</p>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {into && onOpen ? (
        <div className="flex flex-wrap gap-2">
          <Button size="lg" disabled={disabled || pending} onClick={() => onOpen(into.id)}>
            Open that bill
          </Button>
          {session.status === "combined" ? (
            <Button size="lg" disabled={disabled || pending} onClick={() => void takeBack()}>
              {pending ? "Taking off…" : "Take it back off"}
            </Button>
          ) : null}
        </div>
      ) : session.status === "combined" ? (
        <div>
          <Button size="lg" disabled={disabled || pending} onClick={() => void takeBack()}>
            {pending ? "Taking off…" : "Take it back off"}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
