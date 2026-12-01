import { requireActor } from "@/lib/server/auth";
import { handler, ok } from "@/lib/server/http";
import { searchTv } from "@/lib/server/tv";

/** YouTube search for the Music screen (needs YOUTUBE_API_KEY). */
export const GET = handler(async (req: Request) => {
  await requireActor();
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return ok({ results: await searchTv(q) });
});
