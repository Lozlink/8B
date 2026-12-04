import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, MANAGER_PIN, STAFF_PIN, type Harness } from "./helpers/harness";

// The staff routes read the device and staff cookies; give them a jar to read.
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
// `handler` waits on Next's connection(), which doesn't exist outside a real request.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
  after: () => undefined,
}));

import { hashPin, login, setDeviceCookie } from "@/lib/server/auth";
import * as compsRoute from "@/app/api/comps/route";
import * as compRoute from "@/app/api/comps/[id]/route";
import * as publicCompsRoute from "@/app/api/public/comps/route";
import * as publicCompRoute from "@/app/api/public/comps/[id]/route";

/* The four comp routes: sign-in, the op dispatch, manager PINs, and the public reads' caching. */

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
});

interface Answer {
  status: number;
  cache: string | null;
  body: Record<string, unknown> & { error?: { code: string; message: string; detail?: Record<string, unknown> } };
}
const answer = async (res: Response): Promise<Answer> => ({
  status: res.status,
  cache: res.headers.get("cache-control"),
  body: (await res.json()) as Answer["body"],
});
const req = (url: string, body?: unknown) =>
  new Request(`https://example.test${url}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const list = async () => answer(await compsRoute.GET());
const create = async (body: unknown) => answer(await compsRoute.POST(req("/api/comps", body)));
const read = async (id: string) => answer(await compRoute.GET(req(`/api/comps/${id}`), ctx(id)));
const op = async (id: string, body: unknown) => answer(await compRoute.POST(req(`/api/comps/${id}`, body), ctx(id)));

const DETAILS = {
  name: "Friday 8-Ball",
  // A week from now, so it is always under "Coming up".
  startsAt: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString(),
  format: "single",
  raceTo: 2,
  finalRaceTo: 3,
  gfReset: true,
  entryFeeCents: 1000,
  listed: true,
};

/** Enrols this "iPad" and logs the plain staff member in on it. */
async function signIn(): Promise<void> {
  await h.sql`update public.staff set pin_hash = ${await hashPin(STAFF_PIN)} where id = ${h.staff.actor.staffId}`;
  await h.sql`update public.staff set pin_hash = ${await hashPin(MANAGER_PIN)} where id = ${h.staff.manager.id}`;
  const [d] = await h.sql<{ id: string; label: string }[]>`insert into public.devices (label) values ('Counter') returning id, label`;
  await setDeviceCookie(d.id, d.label);
  await login(h.staff.actor.staffId, STAFF_PIN);
}

describe("staff routes", () => {
  it("nothing works without a logged-in staff member", async () => {
    const id = randomUUID();
    expect((await list()).status).toBe(401);
    expect((await create(DETAILS)).status).toBe(401);
    expect((await read(id)).status).toBe(401);
    expect((await op(id, { op: "add-player", name: "Sam" })).status).toBe(401);
    const [{ n }] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.comps`;
    expect(n).toBe(0);
  });

  it("creates, lists, reads and changes a comp; every change answers with the whole comp", async () => {
    await signIn();
    const made = await create(DETAILS);
    expect(made.status).toBe(200);
    const id = made.body.compId as string;
    expect((await list()).body).toMatchObject({ comps: [{ id, name: "Friday 8-Ball", status: "scheduled" }] });

    for (const name of ["Sam", "Jo", "Kai"]) expect((await op(id, { op: "add-player", name })).status).toBe(200);
    const read1 = await read(id);
    expect(read1).toMatchObject({ status: 200, cache: "no-store", body: { id, playerCount: 3 } });

    const changed = await op(id, { op: "update", name: "Saturday 8-Ball" });
    expect(changed).toMatchObject({ status: 200, body: { id, name: "Saturday 8-Ball", players: expect.any(Array) } });

    const players = read1.body.players as { id: string; name: string }[];
    const fees = await op(id, { op: "take-fees", playerIds: [players[0].id] });
    expect(fees).toMatchObject({ status: 200, body: { sessionId: expect.any(String), comp: { id } } });

    const refused = await op(id, { op: "draw" });
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "fees_unpaid", message: "Sam, Jo and Kai haven't paid.", detail: { names: ["Sam", "Jo", "Kai"] } } },
    });
    const drawnComp = await op(id, { op: "draw", allowUnpaid: true });
    expect(drawnComp).toMatchObject({ status: 200, body: { status: "running" } });
    expect((drawnComp.body.matches as unknown[]).length).toBe(3);
  });

  it("bad input is a 400 with a readable message; an unknown comp is a 404", async () => {
    await signIn();
    expect((await create({ ...DETAILS, format: "triple" })).status).toBe(400);
    expect(await create({ ...DETAILS, name: "" })).toMatchObject({ status: 400, body: { error: { message: "Give the comp a name." } } });
    const id = (await create(DETAILS)).body.compId as string;
    expect((await op(id, { op: "nope" })).status).toBe(400);
    expect((await op(id, { op: "withdraw-player", playerId: "not-an-id" })).status).toBe(400);
    expect((await op(id, { op: "take-fees", playerIds: [] })).status).toBe(400);
    expect((await read(randomUUID())).status).toBe(404);
    expect((await read("nope")).status).toBe(404);
  });

  it("cancel, waive-fee and change-result need a manager's PIN, checked before anything is done", async () => {
    await signIn();
    const id = (await create(DETAILS)).body.compId as string;
    const sam = (await op(id, { op: "add-player", name: "Sam" })).body.players as { id: string }[];
    for (const managerPin of ["9999", STAFF_PIN]) {
      expect((await op(id, { op: "cancel", managerPin, reason: "Called off" })).status, managerPin).toBe(403);
      expect((await op(id, { op: "waive-fee", playerId: sam[0].id, managerPin, reason: "Organiser" })).status, managerPin).toBe(403);
    }
    expect((await read(id)).body).toMatchObject({ status: "scheduled", players: [{ fee: "unpaid" }] });
    expect((await op(id, { op: "cancel", managerPin: MANAGER_PIN })).status).toBe(400);
    const waived = await op(id, { op: "waive-fee", playerId: sam[0].id, managerPin: MANAGER_PIN, reason: "Organiser" });
    expect(waived).toMatchObject({ status: 200, body: { players: [{ fee: "waived" }] } });
    const cancelled = await op(id, { op: "cancel", managerPin: MANAGER_PIN, reason: "Called off" });
    expect(cancelled).toMatchObject({ status: 200, body: { status: "cancelled" } });
    const [a] = await h.sql<{ approved_by_staff_id: string }[]>`
      select approved_by_staff_id from public.audit_log where action = 'comp.cancel' and entity_id = ${id}`;
    expect(a.approved_by_staff_id).toBe(h.staff.manager.id);
  });
});

describe("public routes", () => {
  it("need no sign-in, show listed comps only, and may be cached for a few seconds", async () => {
    await signIn();
    const listed = (await create(DETAILS)).body.compId as string;
    const hidden = (await create({ ...DETAILS, name: "Hidden", listed: false })).body.compId as string;
    mocks.store.clear(); // a customer's phone: no cookies at all

    const all = await answer(await publicCompsRoute.GET());
    expect(all.status).toBe(200);
    expect(all.cache).toBe("public, max-age=0, s-maxage=10, stale-while-revalidate=30");
    expect(all.body).toMatchObject({ upcoming: [{ id: listed, name: "Friday 8-Ball" }], results: [] });
    expect((all.body.upcoming as unknown[]).length).toBe(1);

    const one = await answer(await publicCompRoute.GET(req(`/api/public/comps/${listed}`), ctx(listed)));
    expect(one).toMatchObject({ status: 200, cache: "public, max-age=0, s-maxage=10, stale-while-revalidate=30", body: { id: listed } });

    for (const bad of [hidden, randomUUID(), "nope"]) {
      const r = await answer(await publicCompRoute.GET(req(`/api/public/comps/${bad}`), ctx(bad)));
      expect(r, bad).toMatchObject({ status: 404, body: { error: { code: "not_found", message: "That comp isn't listed." } } });
      // An error carries no caching header, so a comp that becomes listed shows up straight away.
      expect(r.cache ?? "").not.toMatch(/public/);
    }
  });
});
