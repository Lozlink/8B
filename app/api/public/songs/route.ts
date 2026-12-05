import { z } from "zod";
import { clientIp } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { handler, ok, readJson } from "@/lib/server/http";
import { phoneId } from "@/lib/server/phone";
import { MAX_STATUS_IDS, createSongRequest, songsForPhone } from "@/lib/server/song-requests";

/** Far more than a request can be. */
const MAX_BYTES = 4_000;

/**
 * The QR pages' music: what's playing, whether requests are open, and where this phone's own
 * requests are up to (`?ids=a,b,c`, ids the phone kept from sending them). No sign-in.
 */
export const GET = handler(async (req: Request) => {
  const raw = new URL(req.url).searchParams.get("ids") ?? "";
  const ids = raw ? raw.split(",").slice(0, MAX_STATUS_IDS) : [];
  // A phone is given its id when the page first loads, before its first request.
  await phoneId();
  return ok(await songsForPhone(ids));
});

/**
 * A customer's song request, for staff to approve on the Music screen. Anyone can send one, so it
 * is checked and limited per phone in lib/server/song-requests.ts.
 */
export const POST = handler(async (req: Request) => {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) {
    throw new AppError(413, "too_large", "That's too much to send.");
  }
  const body = await readJson(req, z.unknown());
  return ok({ request: await createSongRequest(body, { phone: await phoneId(), ip: await clientIp() }) });
});
