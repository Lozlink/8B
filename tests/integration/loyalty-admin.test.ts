import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { at, audits } from "./helpers/util";
import type { Actor } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import {
  adjustMember,
  editMember,
  getAdminLoyalty,
  getAdminLoyaltyMember,
  getLoyaltySettings,
  saveLoyaltySettings,
} from "@/lib/server/loyalty";
import { attachMember, removeMember } from "@/lib/server/loyalty-bills";
import { markPaid, reversePaid, startSession, stopSession } from "@/lib/server/sessions";

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
});
afterAll(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.reset();
  vi.restoreAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await h.sql`update public.settings set loyalty_on = true`;
});

const DAY = 24 * 60;

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("expected the call to fail");
}

/** A 60-minute bill on `table`, `day` days after T0, with the member attached by `by`. Returns the bill id (awaiting payment). */
async function bill(table: string, day: number, who: { memberId: string } | { phone: string; name: string }, by: Actor): Promise<{ id: string; memberId: string }> {
  const { sessionId } = await startSession(h.staff.actor, h.tableId(table), at(day * DAY));
  await stopSession(h.staff.actor, sessionId, at(day * DAY + 60));
  const out = await attachMember(by, sessionId, who);
  return { id: sessionId, memberId: out.member.id };
}

/** A visit for the member on `day`, put on by `by`. */
async function visit(table: string, day: number, who: { memberId: string } | { phone: string; name: string }, by: Actor = h.staff.actor): Promise<{ id: string; memberId: string }> {
  const b = await bill(table, day, who, by);
  await markPaid(h.staff.managerActor, b.id, "cash", { cardConfirmed: false }, at(day * DAY + 70));
  return b;
}

const manager = () => [h.staff.managerActor, h.staff.manager] as const;

describe("A1. members list and search", () => {
  it("lists members who haven't been removed, most recent visit first; searches by name or the last 3 digits", async () => {
    const sam = (await visit("Table 1", 0, { phone: "0412 345 678", name: "Sam" })).memberId;
    const samantha = (await bill("Table 2", 0, { phone: "0412 000 111", name: "Samantha" }, h.staff.actor)).memberId;
    const jo = (await visit("Table 3", 2, { phone: "0499 111 222", name: "Jo" })).memberId;
    const gone = (await bill("Table 4", 0, { phone: "0455 555 555", name: "Al" }, h.staff.actor)).memberId;
    await removeMember(...manager(), gone, "Asked to be forgotten");

    const all = await getAdminLoyalty(null);
    expect(all.memberCount).toBe(3);
    expect(all.members.map((m) => m.id)).toEqual([jo, sam, samantha]);
    expect(all.settings).toEqual(await getLoyaltySettings(h.sql));
    expect(all.members[1]).toMatchObject({
      id: sam,
      name: "Sam",
      phoneMasked: "04xx xxx 678",
      balance: 1,
      target: 10,
      rewardsReady: 0,
      rewardsUsed: 0,
      createdByName: "Sam Staff",
      removed: null,
    });
    expect(all.members[1].lastVisitAt).toEqual(expect.any(String));
    expect(all.members[2].lastVisitAt).toBeNull();
    expect(JSON.stringify(all)).not.toMatch(/0412345678|0412000111|0499111222/);

    expect((await getAdminLoyalty("sam")).members.map((m) => m.name)).toEqual(["Sam", "Samantha"]);
    expect((await getAdminLoyalty("ANTH")).members.map((m) => m.name)).toEqual(["Samantha"]);
    expect((await getAdminLoyalty("678")).members.map((m) => m.name)).toEqual(["Sam"]);
    expect((await getAdminLoyalty(" 1 1 1 ")).members.map((m) => m.name)).toEqual(["Samantha"]);
    expect((await getAdminLoyalty("0499 111 222")).members.map((m) => m.name)).toEqual(["Jo"]);
    // Wildcards are taken literally.
    expect((await getAdminLoyalty("%")).members).toEqual([]);
    expect((await getAdminLoyalty("_")).members).toEqual([]);
    // A removed member can't be found by search, not even as "Removed".
    expect((await getAdminLoyalty("removed")).members).toEqual([]);
    expect((await getAdminLoyalty("555")).members).toEqual([]);
  });
});

describe("A2. one member's ledger", () => {
  it("newest first, with who, the bill, and which rows were reversed", async () => {
    const { id, memberId } = await visit("Table 1", 0, { phone: "0412345678", name: "Sam" });
    await reversePaid(h.staff.managerActor, h.staff.manager, id, "Wrong bill");
    await adjustMember(...manager(), memberId, 3, "Paper card");

    const { member, events } = await getAdminLoyaltyMember(memberId);
    expect(member).toMatchObject({ id: memberId, balance: 3, removed: null });
    expect(events.map((e) => [e.kind, e.delta, e.reversed])).toEqual([
      ["adjust", 3, false],
      ["reverse", -1, false],
      ["visit", 1, true],
    ]);
    expect(events[0]).toMatchObject({ byName: "Mia Manager", approvedByName: "Mia Manager", reason: "Paper card", sessionId: null, billLabel: null });
    expect(events[1]).toMatchObject({ byName: "Mia Manager", approvedByName: "Mia Manager", sessionId: id, billLabel: "Table 1" });
    expect(events[2]).toMatchObject({ byName: "Sam Staff", approvedByName: null, sessionId: id, billLabel: "Table 1" });
    expect(events[0].at).toEqual(expect.any(String));
  });

  it("a removed member still opens, with who removed them and why; an unknown id is a 404", async () => {
    const { memberId } = await bill("Table 1", 0, { phone: "0412345678", name: "Sam" }, h.staff.actor);
    await removeMember(...manager(), memberId, "Asked to be forgotten");
    const { member } = await getAdminLoyaltyMember(memberId);
    expect(member).toMatchObject({ name: "Removed", phoneMasked: "", removed: { byName: "Mia Manager", reason: "Asked to be forgotten" } });
    expect(await failure(getAdminLoyaltyMember("00000000-0000-4000-8000-00000000abcd"))).toMatchObject({ status: 404 });
    expect(await failure(getAdminLoyaltyMember("nope"))).toMatchObject({ status: 404 });
  });
});

describe("A3. adjust", () => {
  it("writes an adjust row with the manager and the reason, audited with the balance before and after", async () => {
    const { memberId } = await bill("Table 1", 0, { phone: "0412345678", name: "Sam" }, h.staff.actor);
    const out = await adjustMember(...manager(), memberId, 12, "Paper card from the old system");
    expect(out).toMatchObject({ id: memberId, balance: 12, rewardsReady: 1 });
    const minus = await adjustMember(...manager(), memberId, -15, "Counted twice");
    expect(minus).toMatchObject({ balance: -3, rewardsReady: 0 });

    const rows = await h.sql<{ kind: string; delta: number; staff_id: string; approved_by: string; reason: string; device_label: string }[]>`
      select kind, delta, staff_id, approved_by, reason, device_label from public.loyalty_events where member_id = ${memberId} order by created_at`;
    expect(rows[0]).toEqual({
      kind: "adjust",
      delta: 12,
      staff_id: h.staff.managerActor.staffId,
      approved_by: h.staff.manager.id,
      reason: "Paper card from the old system",
      device_label: "Counter",
    });
    const a = await audits(h, memberId, "loyalty.adjust");
    expect(a).toHaveLength(2);
    expect(a[1]).toMatchObject({ approved_by_staff_id: h.staff.manager.id, reason: "Counted twice", before: { balance: 12 }, after: { delta: -15, balance: -3 } });
  });

  it("refuses 0, more than 1000 either way, part visits, a short reason, a removed member and an unknown one", async () => {
    const { memberId } = await bill("Table 1", 0, { phone: "0412345678", name: "Sam" }, h.staff.actor);
    for (const delta of [0, 1001, -1001, 1.5, Number.NaN]) {
      expect(await failure(adjustMember(...manager(), memberId, delta, "Paper card")), String(delta)).toMatchObject({ status: 400 });
    }
    expect(await failure(adjustMember(...manager(), memberId, 1, "ab"))).toMatchObject({ status: 400, message: "A reason is required." });
    expect(await failure(adjustMember(...manager(), "00000000-0000-4000-8000-00000000abcd", 1, "Paper card"))).toMatchObject({ status: 404 });
    await removeMember(...manager(), memberId, "Asked to be forgotten");
    expect(await failure(adjustMember(...manager(), memberId, 1, "Paper card"))).toMatchObject({ status: 409 });
    const [n] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.loyalty_events`;
    expect(n.n).toBe(0);
  });
});

describe("A4. edit", () => {
  it("fixes a name or a number; another member's number is a 409; the audit row never carries the number", async () => {
    const sam = (await bill("Table 1", 0, { phone: "0412345678", name: "Sam" }, h.staff.actor)).memberId;
    const jo = (await bill("Table 2", 0, { phone: "0499111222", name: "Jo" }, h.staff.actor)).memberId;

    expect(await editMember(...manager(), sam, { name: " Samuel " }, "Spelled wrong")).toMatchObject({ name: "Samuel", phoneMasked: "04xx xxx 678" });
    expect(await editMember(...manager(), sam, { phone: "+61 400 000 001" }, "New phone")).toMatchObject({ phoneMasked: "04xx xxx 001" });

    const e = await failure(editMember(...manager(), jo, { phone: "0400 000 001" }, "Typo"));
    expect(e).toMatchObject({ status: 409, message: "Another member already has that number." });
    expect(await failure(editMember(...manager(), jo, { phone: "12345" }, "Typo"))).toMatchObject({ status: 400 });
    expect(await failure(editMember(...manager(), jo, { name: "" }, "Typo"))).toMatchObject({ status: 400 });
    expect(await failure(editMember(...manager(), jo, {}, "Typo"))).toMatchObject({ status: 400 });
    const [j] = await h.sql<{ phone: string; name: string }[]>`select phone, name from public.loyalty_members where id = ${jo}`;
    expect(j).toEqual({ phone: "0499111222", name: "Jo" });

    const rows = await audits(h, sam, "loyalty.edit");
    expect(rows.map((r) => r.after)).toEqual([{ name_changed: true }, { phone_changed: true }]);
    expect(rows.map((r) => r.reason)).toEqual(["Spelled wrong", "New phone"]);
    const [dump] = await h.sql<{ text: string }[]>`select coalesce(string_agg(row_to_json(a)::text, ' '), '') as text from public.audit_log a`;
    expect(dump.text).not.toMatch(/0400000001|0412345678|0499111222/);

    // Saving what is already there writes nothing.
    await editMember(...manager(), sam, { name: "Samuel" }, "No change");
    expect(await audits(h, sam, "loyalty.edit")).toHaveLength(2);
  });

  it("a removed member's old number is free for someone else; a removed member can't be edited", async () => {
    const sam = (await bill("Table 1", 0, { phone: "0412345678", name: "Sam" }, h.staff.actor)).memberId;
    const jo = (await bill("Table 2", 0, { phone: "0499111222", name: "Jo" }, h.staff.actor)).memberId;
    await removeMember(...manager(), sam, "Asked to be forgotten");
    expect(await editMember(...manager(), jo, { phone: "0412345678" }, "Took over the number")).toMatchObject({ phoneMasked: "04xx xxx 678" });
    expect(await failure(editMember(...manager(), sam, { name: "Sam" }, "Back again"))).toMatchObject({ status: 409 });
  });
});

describe("A5. settings", () => {
  const good = { on: true, visits: 8, minMinutes: 45, rewardName: "Free  hour ", rewardCents: 2000 };

  it("saves all five, audited with before, after and the reason; saving the same again writes nothing", async () => {
    await saveLoyaltySettings(...manager(), good, "Owner's numbers");
    expect(await getLoyaltySettings(h.sql)).toEqual({ on: true, visits: 8, minMinutes: 45, rewardName: "Free hour", rewardCents: 2000 });
    const rows = await h.sql<{ before: unknown; after: unknown; reason: string; approved_by_staff_id: string }[]>`
      select before, after, reason, approved_by_staff_id from public.audit_log where action = 'loyalty.settings'`;
    expect(rows).toEqual([
      {
        before: { on: true, visits: 10, minMinutes: 60, rewardName: "Free hour", rewardCents: 2500 },
        after: { on: true, visits: 8, minMinutes: 45, rewardName: "Free hour", rewardCents: 2000 },
        reason: "Owner's numbers",
        approved_by_staff_id: h.staff.manager.id,
      },
    ]);
    await saveLoyaltySettings(...manager(), good, "Again");
    const [n] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.audit_log where action = 'loyalty.settings'`;
    expect(n.n).toBe(1);
  });

  it("refuses anything outside what the database allows, and changes nothing", async () => {
    const bad = [
      { visits: 1 },
      { visits: 51 },
      { visits: 2.5 },
      { minMinutes: -1 },
      { minMinutes: 601 },
      { rewardName: "   " },
      { rewardName: "x".repeat(61) },
      { rewardCents: 99 },
      { rewardCents: 100_001 },
      { rewardCents: 150.5 },
    ];
    for (const b of bad) {
      expect(await failure(saveLoyaltySettings(...manager(), { ...good, ...b }, "Owner's numbers")), JSON.stringify(b)).toMatchObject({ status: 400 });
    }
    expect(await failure(saveLoyaltySettings(...manager(), good, " "))).toMatchObject({ status: 400 });
    expect(await getLoyaltySettings(h.sql)).toEqual({ on: true, visits: 10, minMinutes: 60, rewardName: "Free hour", rewardCents: 2500 });
  });
});

describe("A6. the watch list", () => {
  it("visits per staff member over 30 days, flagging a member with 5 or more from the same person", async () => {
    const x = (await visit("Table 1", 0, { phone: "0412345678", name: "Xavier" })).memberId;
    for (let day = 1; day <= 4; day++) await visit("Table 1", day, { memberId: x });
    const y = (await visit("Table 2", 0, { phone: "0499111222", name: "Yasmin" })).memberId;
    for (let day = 1; day <= 3; day++) await visit("Table 2", day, { memberId: y });
    // Put on by the manager: their own row.
    await visit("Table 2", 4, { memberId: y }, h.staff.managerActor);
    // A reversed visit doesn't count.
    const { id } = await visit("Table 3", 5, { memberId: y });
    await reversePaid(h.staff.managerActor, h.staff.manager, id, "Wrong bill");

    const { watch } = await getAdminLoyalty(null);
    expect(watch).toEqual([
      {
        staffId: h.staff.actor.staffId,
        staffName: "Sam Staff",
        visits: 9,
        flagged: [{ memberId: x, memberName: "Xavier", visits: 5 }],
      },
      { staffId: h.staff.managerActor.staffId, staffName: "Mia Manager", visits: 1, flagged: [] },
    ]);
  });

  it("visits older than 30 days drop off", async () => {
    const { memberId } = await visit("Table 1", 0, { phone: "0412345678", name: "Xavier" });
    expect((await getAdminLoyalty(null)).watch).toHaveLength(1);
    await h.raw(null, `alter table public.loyalty_events disable trigger loyalty_events_no_update`);
    try {
      await h.raw(null, `update public.loyalty_events set created_at = now() - interval '31 days' where member_id = '${memberId}'`);
    } finally {
      await h.raw(null, `alter table public.loyalty_events enable trigger loyalty_events_no_update`);
    }
    expect((await getAdminLoyalty(null)).watch).toEqual([]);
  });
});
