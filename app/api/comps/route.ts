import { z } from "zod";
import { requireActor } from "@/lib/server/auth";
import { createComp, listComps } from "@/lib/server/comps";
import { handler, ok, readJson } from "@/lib/server/http";

// Shape only: the limits (name 1–60 characters, races 1–15, a fee up to $1,000) are checked by
// createComp, which answers in words staff can act on.
const createBody = z.object({
  name: z.string().max(500),
  startsAt: z.string().max(100),
  format: z.enum(["single", "double"]),
  raceTo: z.number(),
  finalRaceTo: z.number(),
  gfReset: z.boolean(),
  entryFeeCents: z.number(),
  listed: z.boolean(),
});

/** Comps that aren't over (soonest first), then the last 20 that are (newest first). */
export const GET = handler(async () => {
  await requireActor();
  return ok(await listComps());
});

/** Any staff member sets up a comp. */
export const POST = handler(async (req: Request) => {
  const actor = await requireActor();
  const body = await readJson(req, createBody);
  return ok(await createComp(actor, body));
});
