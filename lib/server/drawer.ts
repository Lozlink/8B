import "server-only";
import { currentBusinessDate, formatYMD, ymdFromText } from "@/lib/domain/business-day";
import type { CashMovementDTO, CashMovementKind, DayOpenDTO, FloorDrawerDTO } from "@/lib/domain/types";
import { audit } from "./audit";
import type { Actor, Manager } from "./auth";
import { db, withTx, type Db, type Tx } from "./db";
import { AppError, badRequest, conflict, notFound } from "./errors";
import { getSettings, type Settings } from "./repo";

/*
 * The cash drawer: the float counted when a business day opens, and cash paid in and out during
 * the day. Square's API can't hold either (its Cash Drawers API only reads drawer shifts), so the
 * app keeps the drawer and End of day expects
 *
 *   float + cash sales − cash refunds + paid in − paid out.
 *
 * Every row is permanent. A float is recounted (a new row, with a manager and a reason), never
 * edited: lowering the float after the fact would hide cash missing from the drawer. A paid in or
 * out entered by mistake is voided by a manager and stays on record.
 */

/** The float to start from when nobody has counted or closed one yet (the venue's float). */
export const DEFAULT_FLOAT_CENTS = 20_000;
const FLOAT_MAX_CENTS = 10_000_000;
const MOVE_MAX_CENTS = 1_000_000;
const NOTE_MAX = 500;
const MOVE_REASON_MAX = 200;
const VOID_REASON_MAX = 500;
/** A first count sent again within this long (a lost answer) answers with the count already made. */
const RETRY_WINDOW_MS = 120_000;

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const currentDate = (s: Settings, now = new Date()) =>
  formatYMD(currentBusinessDate(now, s.businessDayStartMinute, s.timezone));

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface OpenRow {
  id: string;
  business_date: string;
  seq: number;
  opened_at: Date;
  opened_by: string;
  opened_by_name: string;
  approved_by_name: string | null;
  device_label: string | null;
  float_cents: number;
  note: string | null;
  reason: string | null;
}

const openDTO = (r: OpenRow): DayOpenDTO => ({
  id: r.id,
  businessDate: r.business_date,
  seq: r.seq,
  openedAt: r.opened_at.toISOString(),
  openedByName: r.opened_by_name,
  approvedByName: r.approved_by_name,
  deviceLabel: r.device_label,
  floatCents: r.float_cents,
  note: r.note,
  reason: r.reason,
});

async function openRows(q: Db, date: string): Promise<OpenRow[]> {
  return q<OpenRow[]>`
    select o.id, o.business_date::text as business_date, o.seq, o.opened_at, o.opened_by,
           ob.name as opened_by_name, ab.name as approved_by_name, o.device_label, o.float_cents, o.note, o.reason
    from public.day_opens o
    join public.staff ob on ob.id = o.opened_by
    left join public.staff ab on ab.id = o.approved_by
    where o.business_date = ${date}::date
    order by o.seq desc`;
}

/** Every count of a day's float, newest first. The first is the one that stands. */
export async function loadOpens(q: Db, date: string): Promise<DayOpenDTO[]> {
  return (await openRows(q, date)).map(openDTO);
}

interface MoveRow {
  id: string;
  kind: CashMovementKind;
  amount_cents: number;
  reason: string;
  at: Date;
  created_by: string;
  by_name: string;
  device_label: string | null;
  voided_at: Date | null;
  voided_by_name: string | null;
  void_approved_by_name: string | null;
  void_reason: string | null;
}

const moveDTO = (r: MoveRow): CashMovementDTO => ({
  id: r.id,
  kind: r.kind,
  amountCents: r.amount_cents,
  reason: r.reason,
  at: r.at.toISOString(),
  byName: r.by_name,
  deviceLabel: r.device_label,
  voided:
    r.voided_at && r.void_reason
      ? { at: r.voided_at.toISOString(), byName: r.voided_by_name ?? "", approvedByName: r.void_approved_by_name ?? "", reason: r.void_reason }
      : null,
});

const MOVE_SELECT = (q: Db) => q`
  select m.id, m.kind, m.amount_cents, m.reason, m.at, m.created_by, cb.name as by_name, m.device_label,
         m.voided_at, vb.name as voided_by_name, va.name as void_approved_by_name, m.void_reason
  from public.cash_movements m
  join public.staff cb on cb.id = m.created_by
  left join public.staff vb on vb.id = m.voided_by
  left join public.staff va on va.id = m.void_approved_by`;

/** Paid in and out in [from, to), oldest first, voided ones included. */
export async function loadMovements(q: Db, from: Date, to: Date): Promise<CashMovementDTO[]> {
  const rows = await q<MoveRow[]>`${MOVE_SELECT(q)} where m.at >= ${from} and m.at < ${to} order by m.at, m.id`;
  return rows.map(moveDTO);
}

async function moveRow(q: Db, id: string): Promise<MoveRow | null> {
  const [row] = await q<MoveRow[]>`${MOVE_SELECT(q)} where m.id = ${id}::uuid`;
  return row ?? null;
}

/** What counts of the movements: voided ones are left out. */
export function sumMovements(movements: readonly CashMovementDTO[]): { paidInCents: number; paidOutCents: number } {
  let paidInCents = 0;
  let paidOutCents = 0;
  for (const m of movements) {
    if (m.voided) continue;
    if (m.kind === "in") paidInCents += m.amountCents;
    else paidOutCents += m.amountCents;
  }
  return { paidInCents, paidOutCents };
}

/** The last float anyone counted or closed with, else the default. */
export async function lastFloatCents(q: Db): Promise<number> {
  const [row] = await q<{ float_cents: number }[]>`
    select float_cents from (
      select float_cents, opened_at as at from public.day_opens
      union all
      select float_cents, closed_at as at from public.day_closes
    ) f
    order by at desc
    limit 1`;
  return row?.float_cents ?? DEFAULT_FLOAT_CENTS;
}

/** For the floor: has the business day running now been opened? */
export async function floorDrawer(q: Db): Promise<FloorDrawerDTO> {
  const settings = await getSettings(q);
  const businessDate = currentDate(settings);
  const [[row], suggested] = await Promise.all([
    q<{ opened: boolean }[]>`select exists (select 1 from public.day_opens where business_date = ${businessDate}::date) as opened`,
    lastFloatCents(q),
  ]);
  return { businessDate, opened: row?.opened === true, suggestedFloatCents: suggested };
}

// ---------------------------------------------------------------------------
// Counting the float
// ---------------------------------------------------------------------------

export interface CountFloatInput {
  /** YYYY-MM-DD; null = the business day running now. */
  date: string | null;
  floatCents: number;
  note?: string | null;
  /** Required to recount. */
  reason?: string | null;
}

/**
 * Counts the float into the drawer. Any staff member can make the first count of the day running
 * now. Counting a day again needs `manager` (their PIN was checked by the route) and a reason.
 */
export async function countFloat(actor: Actor, manager: Manager | null, input: CountFloatInput): Promise<{ open: DayOpenDTO }> {
  const { floatCents } = input;
  if (!Number.isInteger(floatCents) || floatCents < 0 || floatCents > FLOAT_MAX_CENTS) {
    throw badRequest("Enter the float as a dollar amount.");
  }
  if (floatCents % 5 !== 0) throw badRequest("The float has to end in 0 or 5 cents.");
  const note = (input.note ?? "").trim() || null;
  if (note && note.length > NOTE_MAX) throw badRequest(`A note can be ${NOTE_MAX} characters at most.`);
  const reason = (input.reason ?? "").trim() || null;
  if (reason && reason.length > NOTE_MAX) throw badRequest(`A reason can be ${NOTE_MAX} characters at most.`);

  const settings = await getSettings(db());
  const today = currentDate(settings);
  const asked = input.date ? ymdFromText(input.date) : null;
  if (input.date && !asked) throw badRequest("date must be YYYY-MM-DD");
  // Both are YYYY-MM-DD, so they compare as text.
  const date = asked ? formatYMD(asked) : today;
  if (date > today) throw badRequest("That day hasn't started yet.");

  const id = await withTx(async (tx) => {
    // Two iPads counting at once: one after the other, so the second sees the first.
    await tx`select pg_advisory_xact_lock(hashtext(${"day_open:" + date}))`;
    const [latest] = await openRows(tx, date);

    // The same count sent again (the answer was lost, or it was tapped twice): answer with the one
    // already made. A first count matches with no PIN; a recount matches with a PIN and its reason.
    if (
      latest &&
      latest.opened_by === actor.staffId &&
      latest.float_cents === floatCents &&
      latest.note === note &&
      (manager ? latest.seq > 1 && latest.reason === reason : latest.seq === 1) &&
      Date.now() - latest.opened_at.getTime() < RETRY_WINDOW_MS
    ) {
      return latest.id;
    }

    if (!latest) {
      if (date !== today) {
        throw new AppError(409, "cant_open", "That day is over and its float wasn't counted. Type the float when you close it.");
      }
    } else if (!manager) {
      throw new AppError(409, "already_open", `The float has already been counted (${dollars(latest.float_cents)}). A manager can recount it.`);
    } else if (!reason || reason.length < 3) {
      throw badRequest("Say why the float is being recounted.");
    }

    const seq = (latest?.seq ?? 0) + 1;
    const recount = latest !== undefined;
    const [row] = await tx<{ id: string }[]>`
      insert into public.day_opens (business_date, seq, opened_by, approved_by, device_label, float_cents, note, reason)
      values (${date}::date, ${seq}, ${actor.staffId}, ${recount ? manager?.id ?? null : null}, ${actor.deviceLabel},
              ${floatCents}, ${note}, ${recount ? reason : null})
      returning id`;
    await audit(tx, {
      actorStaffId: actor.staffId,
      approvedByStaffId: recount ? manager?.id ?? null : null,
      deviceLabel: actor.deviceLabel,
      action: recount ? "drawer.recount" : "drawer.open",
      entity: "day",
      entityId: date,
      before: latest ? { seq: latest.seq, float_cents: latest.float_cents } : undefined,
      after: { seq, float_cents: floatCents },
      reason: recount ? reason : note,
    });
    return row.id;
  });

  const open = (await loadOpens(db(), date)).find((o) => o.id === id);
  if (!open) throw new Error(`float count ${id} was written but can't be read back`);
  return { open };
}

// ---------------------------------------------------------------------------
// Paid in and paid out
// ---------------------------------------------------------------------------

export interface MovementInput {
  /** Made by the iPad and kept across retries of the same entry. */
  id: string;
  kind: CashMovementKind;
  amountCents: number;
  reason: string;
  /** A comp prize (comps.ts): written to cash_movements.comp_id/comp_player_id/comp_place. A paid out only. */
  comp?: { compId: string; playerId: string; place: number };
}

/** Cash paid into or out of the drawer now. Any staff member, with a reason. */
export async function recordMovement(actor: Actor, input: MovementInput): Promise<{ movement: CashMovementDTO }> {
  await withTx((tx) => writeMovement(tx, actor, input));
  const row = await moveRow(db(), input.id);
  if (!row) throw new Error(`cash movement ${input.id} was written but can't be read back`);
  return { movement: moveDTO(row) };
}

/**
 * recordMovement's work, in the caller's transaction (comps.ts pays a prize with the comp locked).
 * `created` is false when the same entry was sent before and nothing new was written.
 */
export async function writeMovement(tx: Tx, actor: Actor, input: MovementInput): Promise<{ created: boolean }> {
  const { id, kind, amountCents } = input;
  if (kind !== "in" && kind !== "out") throw badRequest("Say whether the cash went in or out.");
  if (!Number.isInteger(amountCents) || amountCents < 5 || amountCents > MOVE_MAX_CENTS) {
    throw badRequest(`Enter an amount from $0.05 to ${dollars(MOVE_MAX_CENTS)}.`);
  }
  if (amountCents % 5 !== 0) throw badRequest("Cash comes in 5c steps. Check the amount.");
  const reason = input.reason.trim();
  if (reason.length < 3) throw badRequest(kind === "in" ? "Say what the cash is for." : "Say what the cash was taken for.");
  if (reason.length > MOVE_REASON_MAX) throw badRequest(`A reason can be ${MOVE_REASON_MAX} characters at most.`);
  if (input.comp && kind !== "out") throw badRequest("A prize is cash paid out.");
  const comp = input.comp ?? null;

  const inserted = await tx<{ id: string }[]>`
    insert into public.cash_movements (id, kind, amount_cents, reason, created_by, device_label, comp_id, comp_player_id, comp_place)
    values (${id}::uuid, ${kind}, ${amountCents}, ${reason}, ${actor.staffId}, ${actor.deviceLabel},
            ${comp?.compId ?? null}, ${comp?.playerId ?? null}, ${comp?.place ?? null})
    on conflict (id) do nothing
    returning id`;
  if (inserted.length === 0) {
    // Sent before. The same entry again is fine; anything else under its id is a mistake.
    const [prior] = await tx<
      { kind: string; amount_cents: number; reason: string; created_by: string; comp_id: string | null; comp_player_id: string | null; comp_place: number | null }[]
    >`
      select kind, amount_cents, reason, created_by, comp_id, comp_player_id, comp_place from public.cash_movements where id = ${id}::uuid`;
    if (
      !prior ||
      prior.kind !== kind ||
      prior.amount_cents !== amountCents ||
      prior.reason !== reason ||
      prior.created_by !== actor.staffId ||
      prior.comp_id !== (comp?.compId ?? null) ||
      prior.comp_player_id !== (comp?.playerId ?? null) ||
      prior.comp_place !== (comp?.place ?? null)
    ) {
      throw conflict("That entry was already recorded with different details. Reload and check the drawer.");
    }
    return { created: false };
  }
  await audit(tx, {
    actorStaffId: actor.staffId,
    deviceLabel: actor.deviceLabel,
    action: kind === "in" ? "drawer.paid_in" : "drawer.paid_out",
    entity: "cash_movement",
    entityId: id,
    after: { kind, amount_cents: amountCents, comp_id: comp?.compId, comp_player_id: comp?.playerId, comp_place: comp?.place },
    reason,
  });
  return { created: true };
}

/** A manager (PIN checked by the route) voids a paid in or out. It stays on record and stops counting. */
export async function voidMovement(actor: Actor, manager: Manager, id: string, reasonIn: string): Promise<{ movement: CashMovementDTO }> {
  const reason = reasonIn.trim();
  if (reason.length < 3) throw badRequest("Say why it is being voided.");
  if (reason.length > VOID_REASON_MAX) throw badRequest(`A reason can be ${VOID_REASON_MAX} characters at most.`);

  await withTx(async (tx) => {
    const [row] = await tx<{ kind: string; amount_cents: number; reason: string; voided_at: Date | null }[]>`
      select kind, amount_cents, reason, voided_at from public.cash_movements where id = ${id}::uuid`;
    if (!row) throw notFound("That entry isn't there any more. Reload the drawer.");
    // The `voided_at is null` makes two managers voiding at once safe: one row changes.
    const changed = await tx`
      update public.cash_movements
      set voided_at = now(), voided_by = ${actor.staffId}, void_approved_by = ${manager.id}, void_reason = ${reason}
      where id = ${id}::uuid and voided_at is null
      returning id`;
    if (changed.length === 0) throw conflict("That entry has already been voided.");
    await audit(tx, {
      actorStaffId: actor.staffId,
      approvedByStaffId: manager.id,
      deviceLabel: actor.deviceLabel,
      action: "drawer.void",
      entity: "cash_movement",
      entityId: id,
      before: { kind: row.kind, amount_cents: row.amount_cents, reason: row.reason },
      reason,
    });
  });

  const row = await moveRow(db(), id);
  if (!row) throw new Error(`cash movement ${id} can't be read back`);
  return { movement: moveDTO(row) };
}
