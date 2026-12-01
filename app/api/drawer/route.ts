import { z } from "zod";
import { requireActor, verifyManagerPin } from "@/lib/server/auth";
import { countFloat, recordMovement, voidMovement } from "@/lib/server/drawer";
import { handler, ok, readJson } from "@/lib/server/http";
import { pin, reason, uuid } from "@/lib/server/schemas";

// The cash drawer (lib/server/drawer.ts). Ranges, the 5c rule and the reasons are checked there,
// which answers in words staff can act on; here it is shape only.
const body = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("open"),
    date: z.string().max(10).optional(),
    floatCents: z.number(),
    note: z.string().max(2000).optional(),
    managerPin: pin.optional(),
    reason: z.string().max(2000).optional(),
  }),
  z.object({
    op: z.literal("move"),
    id: uuid,
    kind: z.enum(["in", "out"]),
    amountCents: z.number(),
    reason: z.string().max(2000),
  }),
  z.object({ op: z.literal("void"), id: uuid, managerPin: pin, reason }),
]);

export const POST = handler(async (req: Request) => {
  const actor = await requireActor();
  const b = await readJson(req, body);
  switch (b.op) {
    case "open": {
      // Only a recount needs a manager; when a PIN is sent it is always checked.
      const manager = b.managerPin ? await verifyManagerPin(actor, b.managerPin) : null;
      return ok(await countFloat(actor, manager, { date: b.date ?? null, floatCents: b.floatCents, note: b.note ?? null, reason: b.reason ?? null }));
    }
    case "move":
      return ok(await recordMovement(actor, { id: b.id, kind: b.kind, amountCents: b.amountCents, reason: b.reason }));
    case "void": {
      const manager = await verifyManagerPin(actor, b.managerPin);
      return ok(await voidMovement(actor, manager, b.id, b.reason));
    }
  }
});
