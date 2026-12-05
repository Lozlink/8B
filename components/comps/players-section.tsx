"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Badge, Button, inputClass } from "@/components/ui";
import { ApiError, api } from "@/lib/client/api";
import {
  PLAYER_NAME_MAX,
  canTakeFee,
  canWaive,
  checkPlayerName,
  feeChip,
  isOver,
  listNames,
  ordinal,
  playerDialogApplies,
  playersIn,
  unpaidNames,
} from "@/lib/client/comps-view";
import { authRedirect, errorMessage } from "@/lib/client/errors";
import { useAction } from "@/lib/client/use-action";
import type { CompPlayerDTO } from "@/lib/domain/types";
import { formatCents } from "@/lib/pricing";
import { CompSection, type CompCtx } from "./shared";

type Dialog = { kind: "waive" | "withdraw"; player: CompPlayerDTO } | null;

/**
 * Who's in: add by display name (before the draw), take entry fees on one counter sale, waive a fee
 * (manager), withdraw. Once drawn the list folds away behind a count, so the board sits higher.
 */
export function PlayersSection({ ctx }: { ctx: CompCtx }) {
  const { comp } = ctx;
  const toast = useToast();
  const router = useRouter();
  const { run, pending: taking } = useAction();
  const drawn = comp.matches.length > 0;
  const over = isOver(comp.status);
  const hasFee = comp.entryFeeCents > 0;
  // Before the draw the list is always shown; once drawn it folds away until asked for.
  const [openWhenDrawn, setOpen] = useState(false);
  const open = !drawn || openWhenDrawn;
  const [name, setName] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<Dialog>(null);
  // Names on their way to the server, in the order they were typed.
  const queue = useRef<string[]>([]);
  const sending = useRef(false);
  const [waiting, setWaiting] = useState<readonly string[]>([]);

  const inList = playersIn(comp);
  const withdrawn = comp.players.filter((p) => p.withdrawn);
  const owing = unpaidNames(comp).length;
  const tickable = new Set(comp.players.filter(canTakeFee).map((p) => p.id));
  // Only players whose fee can still be taken stay ticked: one paid or charged on another iPad drops out.
  const chosen = [...ticked].filter((id) => tickable.has(id));
  if (chosen.length !== ticked.size) setTicked(new Set(chosen));
  // A Waive or Withdraw that no longer applies to its player (another iPad got there first) closes.
  if (dialog && !playerDialogApplies(dialog.kind, dialog.player.id, comp)) setDialog(null);
  const check = checkPlayerName(name);

  /**
   * Sends the typed names one at a time. Adding waits on nothing else, so "Sam" then "Al" typed
   * quickly both go; a name the server turns away goes back in the field with the reason.
   */
  const sendQueue = async () => {
    if (sending.current) return;
    sending.current = true;
    const refused: string[] = [];
    let why = "";
    try {
      while (queue.current.length > 0) {
        const next = queue.current[0];
        try {
          ctx.accept(await api.compAddPlayer(comp.id, next));
        } catch (e) {
          const dest = authRedirect(e);
          if (dest) {
            queue.current = [];
            router.replace(dest);
            break;
          }
          refused.push(next);
          why = errorMessage(e);
          // Most likely the comp moved on (drawn on another iPad): show it as it is now.
          void ctx.refresh();
        }
        queue.current.shift();
        setWaiting([...queue.current]);
      }
    } finally {
      sending.current = false;
      setWaiting([...queue.current]);
    }
    if (refused.length > 0) {
      setNameError(`${listNames(refused)} ${refused.length === 1 ? "wasn't" : "weren't"} added. ${why}`);
      setName((cur) => (cur.trim() === "" ? refused[0] : cur));
    }
  };

  const add = () => {
    if (!check.ok) return;
    setNameError(null);
    queue.current.push(check.name);
    setWaiting([...queue.current]);
    setName("");
    // Ready for the next name.
    nameRef.current?.focus();
    void sendQueue();
  };

  const takeFees = async () => {
    if (chosen.length === 0) return;
    const r = await run(() => api.compTakeFees(comp.id, chosen), {
      onError: (e) => {
        // A fee already charged or paid on another iPad: show the comp as it is now (the error still shows).
        if (e instanceof ApiError && e.status === 409) void ctx.refresh();
        return false;
      },
    });
    if (!r) return;
    ctx.accept(r.comp);
    setTicked(new Set());
    ctx.openBill(r.sessionId);
  };

  const toggle = (id: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const summary = `${inList.length} in${hasFee && owing > 0 ? ` · ${owing} not paid` : ""}`;

  return (
    <CompSection
      id="comp-players"
      title="Players"
      aside={
        <div className="flex items-center gap-3">
          <span className="text-base text-muted">{summary}</span>
          {drawn ? (
            <Button aria-expanded={open} aria-controls="comp-players-list" onClick={() => setOpen((v) => !v)}>
              {open ? "Hide" : "Show"}
            </Button>
          ) : null}
        </div>
      }
    >
      {!drawn && !over ? (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <label htmlFor="comp-player-name" className="text-sm font-semibold text-muted">
            Add a player
          </label>
          <div className="flex gap-2">
            <input
              id="comp-player-name"
              ref={nameRef}
              className={inputClass}
              value={name}
              maxLength={PLAYER_NAME_MAX}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="words"
              spellCheck={false}
              enterKeyHint="enter"
              placeholder="Name"
              aria-describedby="comp-player-hint"
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
              }}
            />
            <Button type="submit" variant="primary" className="shrink-0" disabled={!check.ok}>
              Add
            </Button>
          </div>
          <p id="comp-player-hint" className="text-sm text-muted">
            Shown on the website: first name or nickname
          </p>
          {waiting.length > 0 ? (
            <p aria-live="polite" className="text-sm text-muted">
              Adding {listNames(waiting)}…
            </p>
          ) : null}
          {nameError ?? (!check.ok && check.error) ? (
            <p role="alert" className="text-sm text-warn">
              {nameError ?? (!check.ok ? check.error : null)}
            </p>
          ) : null}
        </form>
      ) : null}

      {open ? (
        <div id="comp-players-list" className="flex flex-col gap-3">
          {hasFee && !over && tickable.size > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="accent" disabled={chosen.length === 0 || taking} onClick={() => void takeFees()}>
                {taking ? "Opening…" : chosen.length > 0 ? `Take fees (${chosen.length}) · ${formatCents(chosen.length * comp.entryFeeCents)}` : "Take fees"}
              </Button>
              <Button variant="ghost" disabled={taking} onClick={() => setTicked(chosen.length === tickable.size ? new Set() : new Set(tickable))}>
                {chosen.length === tickable.size ? "Untick all" : "Tick all unpaid"}
              </Button>
            </div>
          ) : null}

          {comp.players.length === 0 ? (
            <p className="py-2 text-muted">Nobody yet.</p>
          ) : (
            <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
              {[...inList, ...withdrawn].map((p) => {
                const billId = p.fee === "on_bill" ? p.feeSessionId : null;
                return (
                  <PlayerRow
                    key={p.id}
                    player={p}
                    showFee={hasFee}
                    canTick={hasFee && !over && canTakeFee(p)}
                    ticked={ticked.has(p.id)}
                    onTick={() => toggle(p.id)}
                    over={over}
                    onOpenBill={billId ? () => ctx.openBill(billId) : null}
                    onWaive={() => setDialog({ kind: "waive", player: p })}
                    onWithdraw={() => setDialog({ kind: "withdraw", player: p })}
                  />
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {dialog?.kind === "waive" ? (
        <ActionDialog
          title={`Waive ${dialog.player.name}'s fee?`}
          description="They're in without paying. Needs a manager PIN."
          requirePin
          submitLabel="Waive fee"
          onClose={() => setDialog(null)}
          onSubmit={async ({ pin, reason }) => {
            ctx.accept(await api.compWaiveFee(comp.id, dialog.player.id, pin, reason));
            toast.show(`${dialog.player.name}'s fee waived`, "success");
          }}
        />
      ) : null}

      {dialog?.kind === "withdraw" ? (
        <ActionDialog
          title={`Withdraw ${dialog.player.name}?`}
          description={
            drawn
              ? "Their match and every later one go to their opponent as a walkover. A fee they paid isn't refunded here."
              : "They're left out of the draw. A fee they paid isn't refunded here."
          }
          noReason
          danger
          submitLabel="Withdraw"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            ctx.accept(await api.compWithdrawPlayer(comp.id, dialog.player.id));
            toast.show(`${dialog.player.name} withdrawn`, "success");
          }}
        />
      ) : null}
    </CompSection>
  );
}

function PlayerRow({
  player: p,
  showFee,
  canTick,
  ticked,
  onTick,
  over,
  onOpenBill,
  onWaive,
  onWithdraw,
}: {
  player: CompPlayerDTO;
  showFee: boolean;
  canTick: boolean;
  ticked: boolean;
  onTick: () => void;
  over: boolean;
  onOpenBill: (() => void) | null;
  onWaive: () => void;
  onWithdraw: () => void;
}) {
  const chip = feeChip(p.fee);
  return (
    <li className="flex min-h-16 flex-wrap items-center gap-3 rounded-xl border border-line bg-bg px-3 py-2">
      {canTick ? (
        <label className="-my-1 flex size-11 shrink-0 items-center justify-center">
          <input type="checkbox" className="size-6 accent-[#f47b20]" checked={ticked} onChange={onTick} aria-label={`Take ${p.name}'s fee`} />
        </label>
      ) : showFee && !over ? (
        <span aria-hidden className="size-11 shrink-0" />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className={`break-words text-lg font-semibold ${p.withdrawn ? "text-muted line-through" : ""}`}>{p.name}</span>
        <span className="flex flex-wrap items-center gap-2">
          {p.withdrawn ? <span className="text-sm font-semibold text-muted">Withdrawn</span> : null}
          {showFee ? <Badge tone={chip.tone}>{chip.label}</Badge> : null}
          {p.place !== null ? <span className="text-sm font-semibold">{ordinal(p.place)}</span> : null}
        </span>
      </div>
      {!p.withdrawn && !over ? (
        <div className="flex shrink-0 flex-wrap gap-2">
          {onOpenBill ? (
            <Button onClick={onOpenBill} aria-label={`Open ${p.name}'s bill`}>
              Open bill
            </Button>
          ) : null}
          {showFee && canWaive(p) ? (
            <Button variant="ghost" onClick={onWaive} aria-label={`Waive ${p.name}'s fee`}>
              Waive
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onWithdraw} aria-label={`Withdraw ${p.name}`}>
            Withdraw
          </Button>
        </div>
      ) : null}
    </li>
  );
}
