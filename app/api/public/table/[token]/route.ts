import { handler, ok } from "@/lib/server/http";
import { publicTable } from "@/lib/server/table-page";

/**
 * A table's QR page: the time played and the amount owed for what's on the table now, and nothing
 * else (lib/server/table-page.ts). No sign-in: the token in the printed code is the only key.
 */
export const GET = handler(async (_req: Request, ctx: RouteContext<"/api/public/table/[token]">) => {
  const { token } = await ctx.params;
  return ok(await publicTable(token));
});
