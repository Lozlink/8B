import { z } from "zod";
import { requireActor } from "@/lib/server/auth";
import { handler, ok, readJson } from "@/lib/server/http";
import { lookupMember } from "@/lib/server/loyalty-bills";

// POST, so the number is never in a URL (or a log of one). Whether it is a mobile is checked by
// lookupMember, which says so in words.
const body = z.object({ phone: z.string().max(40) });

export const POST = handler(async (req: Request) => {
  await requireActor();
  const b = await readJson(req, body);
  return ok({ member: await lookupMember(b.phone) });
});
