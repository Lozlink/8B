import { unstable_rethrow } from "next/navigation";
import { connection } from "next/server";
import { db } from "@/lib/server/db";
import { getLoyaltySettings } from "@/lib/server/loyalty";
import { loyaltyFaqItem, type FaqItem } from "@/lib/site/content";
import { FaqEntry } from "./faq-entry";

/**
 * The loyalty question in the FAQ, read from the settings when the page is requested so it always
 * names the reward as it's set up now. Nothing while loyalty is off, or if the settings can't be read:
 * the rest of the FAQ (and the page) never waits on it failing.
 */
export async function LoyaltyFaqEntry() {
  await connection();
  let item: FaqItem | null = null;
  try {
    item = loyaltyFaqItem(await getLoyaltySettings(db()));
  } catch (e) {
    unstable_rethrow(e);
    console.error("[site] loyalty settings unavailable for the FAQ", e instanceof Error ? e.message : e);
  }
  return item ? <FaqEntry item={item} /> : null;
}
