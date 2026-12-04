"use client";

import { useCallback, useEffect, useRef } from "react";
import { useToast } from "@/components/toast";
import { paidMessage } from "@/lib/domain/loyalty";
import type { LoyaltyPaidDTO, LoyaltySettingsDTO, SessionDTO } from "@/lib/domain/types";
import { paidToastFromSession } from "./loyalty-view";

/**
 * The loyalty toast once a member's bill is paid, said once per bill.
 *
 * Mark paid answers with `loyalty`: pass it to the returned function. A bill that turns paid on its
 * own (a card on the Terminal, a Square POS cash sale) is caught when the sheet's reload sees it
 * paid with an outcome, but only if this sheet saw it unpaid first, so opening a bill that was
 * already paid says nothing.
 */
export function useLoyaltyPaidToast(
  session: Pick<SessionDTO, "status" | "loyalty"> | null,
  settings: Pick<LoyaltySettingsDTO, "rewardName"> | null | undefined,
): (loyalty: LoyaltyPaidDTO | undefined) => void {
  const toast = useToast();
  const said = useRef(false);
  const sawUnpaid = useRef(false);

  useEffect(() => {
    if (!session) return;
    if (session.status !== "paid") {
      sawUnpaid.current = true;
      return;
    }
    if (said.current || !sawUnpaid.current) return;
    const message = paidToastFromSession(session, settings);
    if (!message) return;
    said.current = true;
    toast.show(message, "success");
  }, [session, settings, toast]);

  return useCallback(
    (loyalty: LoyaltyPaidDTO | undefined) => {
      if (!loyalty || said.current) return;
      said.current = true;
      toast.show(paidMessage(loyalty), "success");
    },
    [toast],
  );
}
