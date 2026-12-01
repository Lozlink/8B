import { localDate, localToUtc } from "@/lib/pricing";

export interface LocalYMD {
  y: number;
  m: number;
  d: number;
}

/** [from, to) for the business day that starts on `date` at `startMinute` local time. */
export function businessWindow(date: LocalYMD, startMinute: number, tz: string): { from: Date; to: Date } {
  const from = localToUtc(tz, date.y, date.m, date.d, startMinute);
  const next = new Date(Date.UTC(date.y, date.m - 1, date.d + 1));
  const to = localToUtc(tz, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), startMinute);
  return { from: new Date(from), to: new Date(to) };
}

/** The business date `now` falls in: before the cut-over (e.g. 06:00) it's still the previous day. */
export function currentBusinessDate(now: Date, startMinute: number, tz: string): LocalYMD {
  const today = localDate(tz, now.getTime());
  const { from } = businessWindow(today, startMinute, tz);
  if (now.getTime() >= from.getTime()) return today;
  const prev = new Date(Date.UTC(today.y, today.m - 1, today.d - 1));
  return { y: prev.getUTCFullYear(), m: prev.getUTCMonth() + 1, d: prev.getUTCDate() };
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-11-21" → { y, m, d }. null when it isn't written that way or isn't a real date (31 February). */
export function ymdFromText(text: string): LocalYMD | null {
  const m = YMD_RE.exec(text);
  if (!m) return null;
  const ymd = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  // Date.UTC rolls 31 February over into March; a date that doesn't survive the round trip isn't one.
  const back = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d));
  if (back.getUTCFullYear() !== ymd.y || back.getUTCMonth() !== ymd.m - 1 || back.getUTCDate() !== ymd.d) return null;
  return ymd;
}

export function formatYMD(d: LocalYMD): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.y}-${pad(d.m)}-${pad(d.d)}`;
}
