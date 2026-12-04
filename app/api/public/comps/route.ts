import { listPublicComps } from "@/lib/server/comps-public";
import { handler, ok } from "@/lib/server/http";

/**
 * The /comps page: listed comps coming up and the last few results (lib/server/comps-public.ts).
 * No sign-in and nothing private, so the CDN may keep an answer for a few seconds: a page left
 * open on many phones costs the database one read every 10 s, not one per phone.
 */
export const GET = handler(async () => {
  return ok(await listPublicComps(), {
    headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=30" },
  });
});
