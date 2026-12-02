import { clientIp } from "@/lib/server/auth";
import { handler, ok } from "@/lib/server/http";
import { customerSource } from "@/lib/server/song-requests";
import { searchTv } from "@/lib/server/tv";

/** YouTube search for the QR pages, from the customers' share of the day's searches. No sign-in. */
export const GET = handler(async (req: Request) => {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return ok({ results: await searchTv(q, { source: customerSource(await clientIp()) }) });
});
