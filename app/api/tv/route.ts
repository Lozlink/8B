import { requireActor } from "@/lib/server/auth";
import { handler, ok, readJson } from "@/lib/server/http";
import { getTv, tvCommand, tvCommandSchema } from "@/lib/server/tv";

/** The Music screen: what's on, the queue, the house playlist and whether the TV is connected. */
export const GET = handler(async () => {
  await requireActor();
  return ok(await getTv());
});

/** Any staff member: add, remove, reorder, skip, pause, volume, clear, house playlist. Answers with the fresh state. */
export const POST = handler(async (req: Request) => {
  const actor = await requireActor();
  const cmd = await readJson(req, tvCommandSchema);
  return ok(await tvCommand(actor, cmd));
});
