import "server-only";
import type { PublicTableDTO } from "@/lib/domain/types";
import { discountCentsFor } from "@/lib/domain/bill";
import { isPricingError, price } from "@/lib/pricing";
import { isPublicToken } from "@/lib/site/qr";
import { db } from "./db";
import { notFound } from "./errors";
import { getPricingConfig, pricingSettingsOf } from "./repo";

/*
 * The page a table's printed QR code opens (/t/<token> on the public site). A printed code points
 * at the table, never at a bill, and anyone who keeps a photo of it can open it later, so this
 * answers with the time played and the amount owed for whatever is on that table now, and nothing
 * else: no names, items, notes, staff or start times.
 */

const codeNotInUse = () => notFound("This code isn't in use any more.");

interface SessionRow {
  id: string;
  status: "running" | "paused" | "awaiting_payment";
  total_cents: number | null;
  items_cents: number;
  discount_kind: "percent" | "amount" | null;
  discount_value: number | null;
}

export async function publicTable(token: string): Promise<PublicTableDTO> {
  if (!isPublicToken(token)) throw codeNotInUse();
  const q = db();
  const [t] = await q<{ id: string; name: string; now: Date }[]>`
    select id, name, now() as now from public.tables where public_token = ${token}`;
  if (!t) throw codeNotInUse();
  const now = t.now;
  const base = { serverNow: now.toISOString(), tableName: t.name };

  // One bill can be on a table at a time (sessions_one_per_table).
  const [s] = await q<SessionRow[]>`
    select id, status, total_cents, items_cents, discount_kind, discount_value
    from public.sessions
    where current_table_id = ${t.id} and status in ('running', 'paused', 'awaiting_payment')
    limit 1`;
  if (!s) return { ...base, bill: null };

  const intervals = await q<{ started_at: Date; ended_at: Date | null }[]>`
    select started_at, ended_at from public.session_intervals where session_id = ${s.id} order by started_at`;
  const elapsedMs = intervals.reduce((sum, i) => sum + Math.max(0, (i.ended_at ?? now).getTime() - i.started_at.getTime()), 0);
  const elapsedS = Math.floor(elapsedMs / 1000);

  if (s.status === "awaiting_payment") {
    return { ...base, bill: { state: "stopped", elapsedS, amountCents: s.total_cents ?? 0 } };
  }

  // Live: the same estimate the floor shows (lib/client/bill-view.ts → sessionBill).
  const { settings, rateCards } = await getPricingConfig(q);
  let tableCents = 0;
  try {
    tableCents = price({
      intervals: intervals.map((i) => ({ startedAt: i.started_at.toISOString(), endedAt: i.ended_at?.toISOString() ?? null })),
      rateCards,
      settings: pricingSettingsOf(settings),
      now: now.getTime(),
    }).totalCents;
  } catch (e) {
    if (!isPricingError(e)) throw e;
    // A rate card gap is staff's to fix; the customer still sees the time and what's been added.
  }
  const before = tableCents + s.items_cents;
  const discount = s.discount_kind && s.discount_value !== null ? Math.min(before, discountCentsFor(before, s.discount_kind, s.discount_value)) : 0;
  return {
    ...base,
    bill: { state: s.status === "running" ? "running" : "paused", elapsedS, amountCents: before - discount },
  };
}
