import { z } from "zod";
import { requireActor, verifyManagerPin } from "@/lib/server/auth";
import {
  addCompPlayer,
  cancelComp,
  changeCompResult,
  drawComp,
  finishComp,
  getComp,
  holdCompTables,
  payCompPrize,
  recordCompResult,
  releaseCompTable,
  startCompMatch,
  takeCompFees,
  undoCompDraw,
  unstartCompMatch,
  updateComp,
  waiveCompFee,
  withdrawCompPlayer,
} from "@/lib/server/comps";
import { handler, ok, readJson } from "@/lib/server/http";
import { pin, reason, uuid } from "@/lib/server/schemas";

// Shape only: lengths, races, frames, places and amounts are checked by lib/server/comps.ts (and
// drawer.ts for a prize), which answer in words staff can act on.
const side = z.enum(["a", "b"]);
const frames = z.number().optional();
const commandBody = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("update"),
    name: z.string().max(500).optional(),
    startsAt: z.string().max(100).optional(),
    format: z.enum(["single", "double"]).optional(),
    raceTo: z.number().optional(),
    finalRaceTo: z.number().optional(),
    gfReset: z.boolean().optional(),
    entryFeeCents: z.number().optional(),
    listed: z.boolean().optional(),
  }),
  z.object({ op: z.literal("add-player"), name: z.string().max(500) }),
  z.object({ op: z.literal("withdraw-player"), playerId: uuid }),
  z.object({ op: z.literal("take-fees"), playerIds: z.array(uuid).min(1, "Choose who is paying.").max(64) }),
  z.object({ op: z.literal("waive-fee"), playerId: uuid, managerPin: pin, reason }),
  z.object({ op: z.literal("hold-tables"), tableIds: z.array(uuid).min(1, "Choose the tables to hold.").max(50) }),
  z.object({ op: z.literal("release-table"), tableId: uuid }),
  z.object({ op: z.literal("draw"), allowUnpaid: z.boolean().default(false) }),
  z.object({ op: z.literal("undo-draw") }),
  z.object({ op: z.literal("start-match"), matchId: uuid, tableId: uuid }),
  z.object({ op: z.literal("unstart-match"), matchId: uuid }),
  z.object({ op: z.literal("result"), matchId: uuid, winner: side, aFrames: frames, bFrames: frames }),
  z.object({
    op: z.literal("change-result"),
    matchId: uuid,
    winner: side,
    aFrames: frames,
    bFrames: frames,
    managerPin: pin,
    reason,
  }),
  z.object({ op: z.literal("pay-prize"), movementId: uuid, playerId: uuid, place: z.number(), amountCents: z.number() }),
  z.object({ op: z.literal("finish") }),
  z.object({ op: z.literal("cancel"), managerPin: pin, reason }),
]);

type Ctx = { params: Promise<{ id: string }> };

/** One comp, with its players, fees, bracket, held tables and prizes. */
export const GET = handler(async (_req: Request, ctx: Ctx) => {
  await requireActor();
  const { id } = await ctx.params;
  return ok(await getComp(id));
});

/**
 * Every change to a comp (lib/client/api.ts, the comps block). Any staff member, except waive-fee,
 * change-result and cancel, which need a manager's PIN. Answers with the whole fresh CompDTO
 * (take-fees: with the new bill's id as well).
 */
export const POST = handler(async (req: Request, ctx: Ctx) => {
  const actor = await requireActor();
  const { id } = await ctx.params;
  const cmd = await readJson(req, commandBody);
  switch (cmd.op) {
    case "update": {
      const { op, ...details } = cmd;
      void op;
      return ok(await updateComp(actor, id, details));
    }
    case "add-player":
      return ok(await addCompPlayer(actor, id, cmd.name));
    case "withdraw-player":
      return ok(await withdrawCompPlayer(actor, id, cmd.playerId));
    case "take-fees":
      return ok(await takeCompFees(actor, id, cmd.playerIds));
    case "waive-fee": {
      const manager = await verifyManagerPin(actor, cmd.managerPin);
      return ok(await waiveCompFee(actor, manager, id, cmd.playerId, cmd.reason));
    }
    case "hold-tables":
      return ok(await holdCompTables(actor, id, cmd.tableIds));
    case "release-table":
      return ok(await releaseCompTable(actor, id, cmd.tableId));
    case "draw":
      return ok(await drawComp(actor, id, { allowUnpaid: cmd.allowUnpaid }));
    case "undo-draw":
      return ok(await undoCompDraw(actor, id));
    case "start-match":
      return ok(await startCompMatch(actor, id, cmd.matchId, cmd.tableId));
    case "unstart-match":
      return ok(await unstartCompMatch(actor, id, cmd.matchId));
    case "result":
      return ok(await recordCompResult(actor, id, cmd.matchId, { winner: cmd.winner, aFrames: cmd.aFrames, bFrames: cmd.bFrames }));
    case "change-result": {
      const manager = await verifyManagerPin(actor, cmd.managerPin);
      const result = { winner: cmd.winner, aFrames: cmd.aFrames, bFrames: cmd.bFrames };
      return ok(await changeCompResult(actor, manager, id, cmd.matchId, result, cmd.reason));
    }
    case "pay-prize":
      return ok(
        await payCompPrize(actor, id, {
          movementId: cmd.movementId,
          playerId: cmd.playerId,
          place: cmd.place,
          amountCents: cmd.amountCents,
        }),
      );
    case "finish":
      return ok(await finishComp(actor, id));
    case "cancel": {
      const manager = await verifyManagerPin(actor, cmd.managerPin);
      return ok(await cancelComp(actor, manager, id, cmd.reason));
    }
  }
});
