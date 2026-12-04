import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, MANAGER_PIN, STAFF_PIN, type Harness } from "./helpers/harness";

// The routes read the device and staff cookies; give them a jar to read (as bill-routes.test.ts).
const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  const hdrs = new Map<string, string>();
  return {
    store,
    hdrs,
    jar: {
      get: (name: string) => (store.has(name) ? { name, value: store.get(name) as string } : undefined),
      has: (name: string) => store.has(name),
      set: (name: string, value: string) => void store.set(name, value),
      delete: (name: string) => void store.delete(name),
    },
    headerBag: { get: (name: string) => hdrs.get(name.toLowerCase()) ?? null },
  };
});
vi.mock("next/headers", () => ({
  cookies: async () => mocks.jar,
  headers: async () => mocks.headerBag,
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
  after: () => undefined,
}));

import { elevate, hashPin, login, setDeviceCookie, type Actor } from "@/lib/server/auth";
import { awaitingPayment, getSession } from "./helpers/util";

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
});
afterAll(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.reset();
  mocks.store.clear();
  mocks.hdrs.clear();
  await h.sql`update public.staff set pin_hash = ${await hashPin(STAFF_PIN)} where id = ${h.staff.actor.staffId}`;
  await h.sql`update public.staff set pin_hash = ${await hashPin(MANAGER_PIN)} where id = ${h.staff.manager.id}`;
  await h.sql`update public.settings set loyalty_on = true`;
});

async function signIn(): Promise<Actor> {
  const [d] = await h.sql<{ id: string; label: string }[]>`insert into public.devices (label) values ('Counter') returning id, label`;
  await setDeviceCookie(d.id, d.label);
  return login(h.staff.actor.staffId, STAFF_PIN);
}

interface Answer {
  status: number;
  body: Record<string, unknown> & { error?: { code: string; message: string; detail?: Record<string, unknown> } };
}

const json = async (res: Response): Promise<Answer> => ({ status: res.status, body: (await res.json()) as Answer["body"] });
const post = (url: string, body: unknown) =>
  new Request(`https://example.test${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function lookup(body: unknown): Promise<Answer> {
  const { POST } = await import("@/app/api/loyalty/lookup/route");
  return json(await POST(post("/api/loyalty/lookup", body)));
}

async function onBill(id: string, body: unknown): Promise<Answer> {
  const { POST } = await import("@/app/api/sessions/[id]/loyalty/route");
  return json(await POST(post(`/api/sessions/${id}/loyalty`, body), { params: Promise.resolve({ id }) }));
}

async function adminGet(query = ""): Promise<Answer> {
  const { GET } = await import("@/app/api/admin/loyalty/route");
  return json(await GET(new Request(`https://example.test/api/admin/loyalty${query}`)));
}

async function adminPost(body: unknown): Promise<Answer> {
  const { POST } = await import("@/app/api/admin/loyalty/route");
  return json(await POST(post("/api/admin/loyalty", body)));
}

describe("R1. staff routes", () => {
  it("nothing works without a logged-in staff member", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    expect((await lookup({ phone: "0412345678" })).status).toBe(401);
    expect((await onBill(id, { op: "attach", phone: "0412345678", name: "Sam" })).status).toBe(401);
    expect((await getSession(h, id)).loyalty_member_id).toBeNull();
  });

  it("lookup, attach, use-reward and detach, with the number masked in every answer", async () => {
    await signIn();
    const id = await awaitingPayment(h, "Table 1", 60);

    expect(await lookup({ phone: "0412 345 678" })).toEqual({ status: 200, body: { member: null } });
    expect(await lookup({ phone: "12345" })).toMatchObject({ status: 400, body: { error: { message: "That isn't an Australian mobile number." } } });
    expect((await lookup({})).status).toBe(400);

    const att = await onBill(id, { op: "attach", phone: "0412 345 678", name: "Sam" });
    expect(att.status).toBe(200);
    expect(att.body.loyalty).toMatchObject({ member: { name: "Sam", phoneMasked: "04xx xxx 678", balance: 0 }, rewardOnBill: false, outcome: null });
    expect(JSON.stringify(att.body)).not.toContain("0412345678");
    const memberId = (att.body.loyalty as { member: { id: string } }).member.id;

    const found = await lookup({ phone: "+61412345678" });
    expect(found.body.member).toMatchObject({ id: memberId, phoneMasked: "04xx xxx 678" });
    expect(JSON.stringify(found.body)).not.toContain("0412345678");

    const notYet = await onBill(id, { op: "use-reward" });
    expect(notYet).toMatchObject({ status: 409, body: { error: { code: "reward_not_ready" } } });

    await h.sql`
      insert into public.loyalty_events (member_id, kind, delta, staff_id, approved_by, reason)
      values (${memberId}, 'adjust', 10, ${h.staff.manager.id}, ${h.staff.manager.id}, 'Paper card')`;
    const used = await onBill(id, { op: "use-reward" });
    expect(used).toMatchObject({ status: 200, body: { loyalty: { rewardOnBill: true, member: { rewardsReady: 0 } } } });
    expect(await getSession(h, id)).toMatchObject({ loyalty_reward: true, total_cents: 0 });

    expect(await onBill(id, { op: "detach" })).toEqual({ status: 200, body: { ok: true } });
    expect(await getSession(h, id)).toMatchObject({ loyalty_member_id: null, loyalty_reward: false, total_cents: 2500 });

    // By id, now that Sam has joined.
    expect((await onBill(id, { op: "attach", memberId })).status).toBe(200);
  });

  it("use-reward over another discount: 409 discount_present with its name, then replaceDiscount", async () => {
    await signIn();
    await h.sql`insert into public.discounts (id, name, kind, value, active) values ('D_10', '10% staff discount', 'percent', 1000, true)`;
    const id = await awaitingPayment(h, "Table 1", 60);
    const att = await onBill(id, { op: "attach", phone: "0412345678", name: "Sam" });
    const memberId = (att.body.loyalty as { member: { id: string } }).member.id;
    await h.sql`
      insert into public.loyalty_events (member_id, kind, delta, staff_id, approved_by, reason)
      values (${memberId}, 'adjust', 10, ${h.staff.manager.id}, ${h.staff.manager.id}, 'Paper card')`;
    await h.sql`update public.sessions set discount_id = 'D_10', discount_name = '10% staff discount', discount_kind = 'percent',
      discount_value = 1000, discount_by = ${h.staff.actor.staffId} where id = ${id}`;

    const ask = await onBill(id, { op: "use-reward", replaceDiscount: false });
    expect(ask).toMatchObject({ status: 409, body: { error: { code: "discount_present", detail: { name: "10% staff discount" } } } });
    expect((await onBill(id, { op: "use-reward", replaceDiscount: true })).status).toBe(200);
    expect(await getSession(h, id)).toMatchObject({ discount_name: "Free hour", loyalty_reward: true });
  });

  it("bad bodies are 400s; loyalty switched off is 409 loyalty_off", async () => {
    await signIn();
    const id = await awaitingPayment(h, "Table 1", 60);
    for (const body of [{}, { op: "nope" }, { op: "attach" }, { op: "attach", phone: "0412345678" }, { op: "attach", memberId: "x" }]) {
      expect((await onBill(id, body)).status, JSON.stringify(body)).toBe(400);
    }
    const both = await onBill(id, { op: "attach", memberId: "00000000-0000-4000-8000-00000000abcd", phone: "0412345678", name: "Sam" });
    expect(both.status).toBe(400);

    await h.sql`update public.settings set loyalty_on = false`;
    expect(await lookup({ phone: "0412345678" })).toMatchObject({ status: 409, body: { error: { code: "loyalty_off" } } });
    expect(await onBill(id, { op: "attach", phone: "0412345678", name: "Sam" })).toMatchObject({ status: 409, body: { error: { code: "loyalty_off" } } });
  });
});

describe("R2. admin route", () => {
  it("needs the Admin unlock", async () => {
    await signIn();
    expect(await adminGet()).toMatchObject({ status: 403, body: { error: { code: "manager_required" } } });
    expect((await adminPost({ op: "settings", on: false, visits: 10, minMinutes: 60, rewardName: "Free hour", rewardCents: 2500, reason: "Off" })).status).toBe(403);
  });

  it("reads the list and a member; saves settings; adjusts, edits and removes, with the unlocked manager as approver", async () => {
    const actor = await signIn();
    await elevate(actor, MANAGER_PIN);
    const id = await awaitingPayment(h, "Table 1", 60);
    const sam = ((await onBill(id, { op: "attach", phone: "0412345678", name: "Sam" })).body.loyalty as { member: { id: string } }).member.id;
    const id2 = await awaitingPayment(h, "Table 2", 60);
    await onBill(id2, { op: "attach", phone: "0499111222", name: "Jo" });

    const list = await adminGet();
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ memberCount: 2, settings: { on: true, visits: 10 } });
    expect(JSON.stringify(list.body)).not.toMatch(/0412345678|0499111222/);

    // Search is a POST, so a number typed into the box never goes in a URL. Read-only: no audit row.
    const names = async (q: string) => {
      const res = await adminPost({ op: "search", q });
      expect(res.status, q).toBe(200);
      expect(res.body, q).toMatchObject({ memberCount: 2, settings: { on: true } });
      return (res.body.members as { name: string }[]).map((m) => m.name);
    };
    expect(await names("sa")).toEqual(["Sam"]);
    expect(await names("678")).toEqual(["Sam"]);
    expect(await names("0499 111 222")).toEqual(["Jo"]);
    expect(await names("")).toEqual((list.body.members as { name: string }[]).map((m) => m.name));
    expect(await adminPost({ op: "search", q: "x".repeat(61) })).toMatchObject({
      status: 400,
      body: { error: { message: "q: Search with 60 characters or fewer." } },
    });
    expect((await adminPost({ op: "search" })).status).toBe(400);
    for (const query of ["?q=678", "?q=0412345678", "?q=", `?q=Sam&member=${sam}`]) {
      expect(await adminGet(query), query).toMatchObject({ status: 400, body: { error: { message: "Search with the search box." } } });
    }
    const [searches] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.audit_log where action like 'loyalty.%' and action <> 'loyalty.join'`;
    expect(searches.n).toBe(0);

    const adj = await adminPost({ op: "adjust", memberId: sam, delta: 4, reason: "Paper card" });
    expect(adj).toMatchObject({ status: 200, body: { member: { id: sam, balance: 4 } } });
    const [row] = await h.sql<{ staff_id: string; approved_by: string }[]>`select staff_id, approved_by from public.loyalty_events where member_id = ${sam}`;
    expect(row).toEqual({ staff_id: h.staff.actor.staffId, approved_by: h.staff.manager.id });

    const one = await adminGet(`?member=${sam}`);
    expect(one).toMatchObject({ status: 200, body: { member: { id: sam, balance: 4 }, events: [{ kind: "adjust", delta: 4 }] } });
    expect((await adminGet("?member=00000000-0000-4000-8000-00000000abcd")).status).toBe(404);

    const clash = await adminPost({ op: "edit", memberId: sam, phone: "0499 111 222", reason: "Typo" });
    expect(clash).toMatchObject({ status: 409, body: { error: { message: "Another member already has that number." } } });
    expect(await adminPost({ op: "edit", memberId: sam, name: "Samuel", reason: "Spelling" })).toMatchObject({ status: 200, body: { member: { name: "Samuel" } } });

    expect(await adminPost({ op: "settings", on: true, visits: 8, minMinutes: 45, rewardName: "Free hour", rewardCents: 2000, reason: "Owner" })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await adminPost({ op: "settings", on: true, visits: 1, minMinutes: 45, rewardName: "Free hour", rewardCents: 2000, reason: "Owner" })).status).toBe(400);
    expect((await adminPost({ op: "adjust", memberId: sam, delta: 4 })).status).toBe(400);

    expect(await adminPost({ op: "remove", memberId: sam, reason: "Asked to be forgotten" })).toEqual({ status: 200, body: { ok: true } });
    expect(await getSession(h, id)).toMatchObject({ loyalty_member_id: null });
    const [m] = await h.sql<{ removed_by: string; remove_approved_by: string }[]>`select removed_by, remove_approved_by from public.loyalty_members where id = ${sam}`;
    expect(m).toEqual({ removed_by: h.staff.actor.staffId, remove_approved_by: h.staff.manager.id });
  });
});
