import { requireDevice } from "@/lib/server/auth";
import { handler, ok, readJson } from "@/lib/server/http";
import { getPlayer, playerCommand, playerCommandSchema } from "@/lib/server/tv";

/*
 * The music player inside the staff app, on the iPad chosen to play (lib/server/tv.ts). These check
 * the device only: the player is an iPad, whoever is signed in on it. Calls from any other device
 * change nothing, and none of this touches bills or money.
 */

export const GET = handler(async () => {
  await requireDevice();
  return ok(await getPlayer());
});

export const POST = handler(async (req: Request) => {
  const device = await requireDevice();
  const cmd = await readJson(req, playerCommandSchema);
  return ok(await playerCommand(device, cmd));
});
