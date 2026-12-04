import { getPublicComp } from "@/lib/server/comps-public";
import { handler, ok } from "@/lib/server/http";

type Ctx = { params: Promise<{ id: string }> };

/**
 * A listed comp's bracket for /comps/[id], which polls it every 20 s while the comp is running.
 * No sign-in; display names only (lib/server/comps-public.ts). 404 for an unknown, unlisted or
 * cancelled comp. The CDN may keep an answer for a few seconds, so a room full of phones polling
 * it costs the database one read every 10 s.
 */
export const GET = handler(async (_req: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  return ok(await getPublicComp(id), {
    headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=30" },
  });
});
