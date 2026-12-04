import { z } from "zod";
import { requireActor } from "@/lib/server/auth";
import { badRequest } from "@/lib/server/errors";
import { handler, ok, readJson } from "@/lib/server/http";
import { attachMember, detachMember, useReward } from "@/lib/server/loyalty-bills";
import { uuid } from "@/lib/server/schemas";

// Shape only: the number and the name are checked by attachMember, which says what's wrong in words.
const body = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("attach"),
    memberId: uuid.optional(),
    phone: z.string().max(40).optional(),
    name: z.string().max(200).optional(),
  }),
  z.object({ op: z.literal("detach") }),
  z.object({ op: z.literal("use-reward"), replaceDiscount: z.boolean().default(false) }),
]);

export const POST = handler(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const actor = await requireActor();
  const { id } = await ctx.params;
  const b = await readJson(req, body);
  switch (b.op) {
    case "attach": {
      if (b.memberId !== undefined && b.phone === undefined && b.name === undefined) {
        return ok({ loyalty: await attachMember(actor, id, { memberId: b.memberId }) });
      }
      if (b.memberId === undefined && b.phone !== undefined && b.name !== undefined) {
        return ok({ loyalty: await attachMember(actor, id, { phone: b.phone, name: b.name }) });
      }
      throw badRequest("Pick a member, or give a number and a first name.");
    }
    case "detach":
      await detachMember(actor, id);
      return ok({ ok: true as const });
    case "use-reward":
      return ok({ loyalty: await useReward(actor, id, { replaceDiscount: b.replaceDiscount }) });
  }
});
