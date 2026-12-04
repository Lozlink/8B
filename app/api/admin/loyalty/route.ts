import { z } from "zod";
import { requireAdmin } from "@/lib/server/admin-route";
import { badRequest } from "@/lib/server/errors";
import { handler, ok, readJson } from "@/lib/server/http";
import { adjustMember, editMember, getAdminLoyalty, getAdminLoyaltyMember, saveLoyaltySettings } from "@/lib/server/loyalty";
import { removeMember } from "@/lib/server/loyalty-bills";
import { reason, uuid } from "@/lib/server/schemas";

const SEARCH_MAX = 60;
const SEARCH_TOO_LONG = `Search with ${SEARCH_MAX} characters or fewer.`;

// Shape only: the ranges (2–50 visits, 0–600 minutes, a 1–60 character name, $1–$1,000, an
// adjustment of −1000 to 1000) are checked by the functions these feed, which say so in words.
const body = z.discriminatedUnion("op", [
  // Read-only. A POST so a number typed into the search box never ends up in a URL (or a log of one).
  z.object({ op: z.literal("search"), q: z.string().max(SEARCH_MAX, SEARCH_TOO_LONG) }),
  z.object({
    op: z.literal("settings"),
    on: z.boolean(),
    visits: z.number(),
    minMinutes: z.number(),
    rewardName: z.string().max(200),
    rewardCents: z.number(),
    reason,
  }),
  z.object({ op: z.literal("adjust"), memberId: uuid, delta: z.number(), reason }),
  z.object({
    op: z.literal("edit"),
    memberId: uuid,
    name: z.string().max(200).optional(),
    phone: z.string().max(40).optional(),
    reason,
  }),
  z.object({ op: z.literal("remove"), memberId: uuid, reason }),
]);

// The list with no search, or `?member=<id>`. A search goes by POST (op "search"), so `?q=` is refused.
export const GET = handler(async (req: Request) => {
  await requireAdmin();
  const p = new URL(req.url).searchParams;
  if (p.has("q")) throw badRequest("Search with the search box.");
  const member = p.get("member");
  if (member !== null) return ok(await getAdminLoyaltyMember(member));
  return ok(await getAdminLoyalty(null));
});

export const POST = handler(async (req: Request) => {
  const { actor, manager } = await requireAdmin();
  const b = await readJson(req, body);
  switch (b.op) {
    case "search":
      return ok(await getAdminLoyalty(b.q));
    case "settings":
      await saveLoyaltySettings(
        actor,
        manager,
        { on: b.on, visits: b.visits, minMinutes: b.minMinutes, rewardName: b.rewardName, rewardCents: b.rewardCents },
        b.reason,
      );
      return ok({ ok: true as const });
    case "adjust":
      return ok({ member: await adjustMember(actor, manager, b.memberId, b.delta, b.reason) });
    case "edit":
      return ok({ member: await editMember(actor, manager, b.memberId, { name: b.name, phone: b.phone }, b.reason) });
    case "remove":
      await removeMember(actor, manager, b.memberId, b.reason);
      return ok({ ok: true as const });
  }
});
