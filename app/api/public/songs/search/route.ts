import { clientIp } from "@/lib/server/auth";
import { handler, ok } from "@/lib/server/http";
import { phoneId } from "@/lib/server/phone";
import { customerPhone, customerSource } from "@/lib/server/song-requests";
import { searchTv } from "@/lib/server/tv";

/** YouTube search for the QR pages, from the customers' share of the day's searches. No sign-in. */
export const GET = handler(async (req: Request) => {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const who = { phone: customerPhone(await phoneId()), source: customerSource(await clientIp()) };
  return ok({ results: await searchTv(q, who) });
});
