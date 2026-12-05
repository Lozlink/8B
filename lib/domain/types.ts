/** DTOs shared by server routes and client components. Dates are ISO strings. */
import type { PricingRateCard, PricingSettings, PriceLine } from "@/lib/pricing";
import type { CompFormat, MatchStatus, Side } from "@/lib/comps/types";
import type { CheckoutStatus, SessionStatus } from "./machine";

export type StaffRole = "staff" | "manager";
export type SettledMethod = "card" | "cash";
export type SettledVia = "square_webhook" | "square_api" | "staff";

export interface MeDTO {
  staff: { id: string; name: string; role: StaffRole };
  device: { id: string; label: string };
}

export interface TableDTO {
  id: string;
  name: string;
  sortOrder: number;
  active: boolean;
}

export interface IntervalDTO {
  id: string;
  tableId: string;
  tableName: string;
  startedAt: string;
  endedAt: string | null;
}

export interface CheckoutDTO {
  id: string;
  attempt: number;
  amountCents: number;
  status: CheckoutStatus;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A fixed-price item from the Square catalogue that can go on a bill. `id` is the Square variation id. */
export interface ProductDTO {
  id: string;
  name: string;
  priceCents: number;
  /** false = GST-free (the Square item has no tax attached). */
  taxed: boolean;
  category: string | null;
  /** The item's barcode in Square (its GTIN, else a SKU that is a barcode), digits only. null = it has none. */
  barcode: string | null;
  /** The item's picture in Square (the full-size original; show it through next/image). null = it has none. */
  imageUrl: string | null;
  /**
   * How many are left to sell right now: Square's count, less what is sitting on bills Square
   * hasn't been told about yet (unpaid bills, and paid ones still on their way). Can be zero or
   * negative; the item can still be sold. null = Square doesn't track stock for this item, or it
   * has never been counted there.
   */
  stock: number | null;
}

/**
 * A discount staff can put on a bill, copied from the Square catalogue.
 *   percent / amount                   — fixed in Square; any staff member can apply it
 *   variable_percent / variable_amount — the value is typed in when applied; needs a manager PIN
 * `value` is basis points for the percent kinds (1000 = 10%) and cents for the amount kinds; null
 * for the variable kinds.
 */
export interface DiscountDTO {
  id: string;
  name: string;
  kind: "percent" | "amount" | "variable_percent" | "variable_amount";
  value: number | null;
}

/**
 * The discount on a bill. One per bill, off the whole bill: table time + items, plus what any bills
 * put on it brought (`SessionDTO.combinedCents`).
 */
export interface BillDiscountDTO {
  /** Square catalogue discount id; null = typed in by a manager. */
  discountId: string | null;
  name: string;
  kind: "percent" | "amount";
  /** Basis points (percent) or cents (amount). */
  value: number;
  /**
   * What it takes off the bill. Exact once the session is stopped; 0 while it is still running
   * (use `discountCentsFor` in lib/domain/bill.ts on the live estimate).
   */
  cents: number;
  byName: string;
}

/**
 * A refund a manager asked for.
 *   pending   — Square hasn't confirmed it yet
 *   completed — done
 *   failed    — Square refused it or it failed; nothing was refunded
 */
export interface RefundDTO {
  id: string;
  amountCents: number;
  /** card = back to the card; cash = handed back and recorded in Square. */
  method: SettledMethod;
  reason: string;
  state: "pending" | "completed" | "failed";
  /** Why it failed or is still waiting, if known. Staff-readable. */
  error: string | null;
  /** the app has stopped trying; a manager has to look at this payment in Square and say what happened */
  needsCheck: boolean;
  createdAt: string;
  byName: string;
  approvedByName: string;
}

/**
 * table   — a table's bill
 * counter — a sale with no table (no table time)
 * part    — a share split off another bill; paid like any bill, but nothing can be added to it
 */
export type BillKind = "table" | "counter" | "part";

/** A share split off a bill, as listed on that bill. Merged-back parts are not listed. */
export interface PartDTO {
  id: string;
  amountCents: number;
  /** Who this share belongs to, if staff named it (the part's own `SessionDTO.customerName`). */
  customerName: string | null;
  /** "combined": the share has been put on another bill and is paid there. */
  status: SessionStatus;
  /** true while a card request for this part is live on the Terminal. */
  onTerminal: boolean;
}

/**
 * A bill that was put on another one ("combined"), as listed on the bill it is on. It keeps its
 * own times, items and discount (open it by `id` to see them); here it is one line and one amount.
 */
export interface CombinedBillDTO {
  id: string;
  kind: BillKind;
  /** What to call it: its tables ("Table 5"), "Counter sale", or "Table 3 · share". */
  label: string;
  customerName: string | null;
  /** What it adds to the bill it is on: its own total. */
  amountCents: number;
  /** The GST inside `amountCents`. */
  gstCents: number;
  /** Table time billed on it. 0 for a counter sale or a share. */
  billedMinutes: number;
}

/**
 * A line on a bill. Name, price and GST flag were copied when it was added.
 *   product — a Square catalogue item (`productId` set)
 *   custom  — a name and price typed in by staff
 *   split   — the single line on a part: its share of the bill it was split from
 */
export interface SessionItemDTO {
  id: string;
  kind: "product" | "custom" | "split";
  productId: string | null;
  name: string;
  unitCents: number;
  quantity: number;
  taxed: boolean;
  addedAt: string;
  addedByName: string;
  /** Set once the item has been taken off the bill (the row is kept). */
  removedAt: string | null;
  removedByName: string | null;
}

/**
 * A cash payment's record in Square.
 *   pending  — still being sent (retried in the background)
 *   recorded — the sale is in Square
 *   refunded — the payment was reversed here and the sale and its refund are both in Square
 *   skipped  — reversed before anything reached Square
 *   failed   — Square refused it or it kept failing; a manager can retry in Admin → Items
 */
export type SquareCashState = "pending" | "recorded" | "refunded" | "skipped" | "failed";

export interface SquareCashDTO {
  state: SquareCashState;
  amountCents: number;
  /** Why the last try failed, if it did. Staff-readable. */
  error: string | null;
}

export interface SessionDTO {
  id: string;
  kind: BillKind;
  /**
   * What to call this bill when it isn't on a table: "Counter sale", "Table 3 · share", or the
   * table names for a table's bill. Always set.
   */
  label: string;
  status: SessionStatus;
  currentTableId: string | null;
  /**
   * Who the bill belongs to, as staff typed it ("Sam", "Tuesday comp"). Null = nobody has named it.
   * Up to 40 characters. Set with `api.setDetails` while the bill is open; `note` the same way.
   */
  customerName: string | null;
  openedAt: string;
  openedByName: string;
  closedAt: string | null;
  billedMinutes: number | null;
  /**
   * What is owed on THIS bill once the session is stopped:
   * table time + itemsCents + combinedCents − discount.cents − splitOffCents. Null while running.
   * On a bill that is itself on another bill (`combinedInto`) it is still the bill's own amount:
   * what it added to the other bill, where it is collected.
   */
  totalCents: number | null;
  discount: BillDiscountDTO | null;
  /** On a part: the bill it was split from. */
  splitOfId: string | null;
  /** On a bill that was split: the total of its parts that still stand (collected on those parts). */
  splitOffCents: number;
  /** On a bill that was split: its parts, oldest first. Empty otherwise. */
  parts: PartDTO[];
  /**
   * Set when this bill has been put on another one: the bill it is on. While that bill is unpaid
   * this one's status is "combined" and nothing can be done to it except `api.uncombine`; once that
   * bill is paid this one is "paid" too (`settledCents` 0: the money is on the other bill).
   */
  combinedInto: { id: string; label: string; customerName: string | null } | null;
  /** The total of `combined`: what the bills put on this one add to it. 0 when there are none. */
  combinedCents: number;
  /** Bills that were put on this one, oldest first (by when each was opened). Empty otherwise. */
  combined: CombinedBillDTO[];
  /** Refunds on this bill that have not failed (pending + completed). */
  refundedCents: number;
  /**
   * Set when this paid bill can be refunded from the app: how the money goes back and the most that
   * can still be refunded. Null when it can't (not paid, fully refunded, the card was taken on
   * another reader, or the cash sale isn't in Square yet).
   */
  refundable: { method: SettledMethod; maxCents: number } | null;
  /** true when the Terminal can print a receipt for this bill (paid, payment known to Square, Terminal paired). */
  canPrintReceipt: boolean;
  /** Sum of the items currently on the bill (0 if none). Valid in every status. */
  itemsCents: number;
  /** Items currently on the bill, oldest first. Removed items are only in SessionDetailDTO. */
  items: SessionItemDTO[];
  settledMethod: SettledMethod | null;
  settledVia: SettledVia | null;
  settledAt: string | null;
  settledByName: string | null;
  /**
   * What was actually collected, once paid. Cash is the bill rounded to the nearest 5c
   * (`cashDueCents` in lib/domain/bill.ts); a card is the amount the card was charged.
   */
  settledCents: number | null;
  /** Where the latest cash payment for this bill stands in Square. Null if it was never paid in cash. */
  squareCash: SquareCashDTO | null;
  voidReason: string | null;
  /** Anything staff want to remember about the bill, up to 200 characters. Null = none. */
  note: string | null;
  intervals: IntervalDTO[];
  /** Latest Terminal checkout attempt, if any. */
  checkout: CheckoutDTO | null;
  /** The loyalty member this bill belongs to. Null = none (always null on counter sales and parts). */
  loyalty: SessionLoyaltyDTO | null;
}

export interface PricingConfigDTO {
  settings: PricingSettings;
  rateCards: PricingRateCard[];
}

export interface FloorDTO {
  serverTime: string;
  tables: TableDTO[];
  /** Sessions occupying a table (running, paused, or a bill still on the table). */
  sessions: SessionDTO[];
  /** Count of bills awaiting payment that are no longer on a table. */
  unpaidOffTableCount: number;
  /**
   * Changes whenever any bill awaiting payment that is NOT on a table changes: a counter sale, a
   * part of a split bill, a bill left unpaid. Those are not in `sessions`, so nothing else in this
   * payload moves when another iPad adds an item to one, discounts it, splits it, sends it to the
   * Terminal or takes payment for it. Opaque: compare it, don't read it. Null when there are none.
   * It does not change when nothing has (the background checks never move it).
   */
  unpaidStamp: string | null;
  pricing: PricingConfigDTO;
  terminalPaired: boolean;
  /**
   * true when the server can hand a cash sale to the Square POS app (SQUARE_APPLICATION_ID is set).
   * Whether THIS iPad offers it is a per-device switch kept in the browser (the iPad on the Square
   * Stand, where the cash drawer is).
   */
  posCashAvailable: boolean;
  /** Items staff can put on a bill (active products, in display order). Empty if none are synced. */
  products: ProductDTO[];
  /** Discounts staff can put on a bill (active ones from Square, by name). Empty if none exist. */
  discounts: DiscountDTO[];
  /** The cash drawer for the business day running now: whether the float has been counted. */
  drawer: FloorDrawerDTO;
  /** Loyalty as it is set up now. When `on` is false, no screen offers it. */
  loyalty: LoyaltySettingsDTO;
  /** Tables held for a comp right now. A held table can't be started; its card says "Comp". */
  compHolds: FloorCompHoldDTO[];
}

/** The floor shows "Count the float" until `opened`. Moves on every iPad when it's counted. */
export interface FloorDrawerDTO {
  /** YYYY-MM-DD: the business day running now. */
  businessDate: string;
  opened: boolean;
  /** What to start the count with: the last float counted or closed, else $200. */
  suggestedFloatCents: number;
}

export interface SessionDetailDTO {
  session: SessionDTO;
  checkouts: CheckoutDTO[];
  /**
   * TABLE TIME ONLY: `totalCents` and `gstCents` here exclude items. The whole bill is
   * `breakdown.totalCents + session.itemsCents` (see lib/domain/bill.ts).
   */
  breakdown: { billedMinutes: number; totalCents: number; gstCents: number; actualMs: number; lines: PriceLine[] } | null;
  /** Items that were taken off this bill, oldest first. */
  removedItems: SessionItemDTO[];
  /** Every refund asked for on this bill, oldest first, including failed ones. */
  refunds: RefundDTO[];
  audit: AuditEntryDTO[];
}

export interface AuditEntryDTO {
  id: string;
  at: string;
  actorName: string | null;
  approvedByName: string | null;
  deviceLabel: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
}

export interface SummaryDTO {
  businessDate: string; // YYYY-MM-DD (local)
  from: string;
  to: string;
  /**
   * Bills closed in the window that are not void.
   *   billedCents   — what is owed on every one of them, parts included (each at its own
   *                   totalCents). A split bill and its parts add up to the bill before the split;
   *                   a part or a bill a manager voided drops out, a merged-back part was never in.
   *                   A part counts on the business day of the bill it was split from, even if the
   *                   split was made on a later day.
   *   count, billedMinutes, itemsCents, discountCents — table and counter bills only. A part is a
   *                   share of one of those, never a bill of its own here.
   *   writtenOffCents — shares a manager voided (parts that are void and were not merged back) on
   *                   bills that are themselves counted here. That money is not in billedCents,
   *                   but the bill's items and discount are still counted whole, so it is shown.
   *   tableCents    — the rest: billedCents − itemsCents + discountCents + writtenOffCents, so
   *                   tableCents + itemsCents − discountCents − writtenOffCents = billedCents
   *                   always holds, and tableCents is the real table time (never negative).
   * One case stays approximate: the REST of a split bill voided after a share was paid. The bill
   * is void, so its items and discount aren't counted, and the paid share's money all shows as
   * table time. The billed figure is exact even then.
   */
  sessions: {
    count: number;
    billedMinutes: number;
    billedCents: number;
    tableCents: number;
    itemsCents: number;
    discountCents: number;
    writtenOffCents: number;
  };
  /**
   * Lines on the table and counter bills counted in `sessions`, biggest first. Custom charges have
   * a null productId and are grouped by name. Split lines are left out.
   */
  itemsSold: { productId: string | null; name: string; quantity: number; cents: number }[];
  /**
   * Refunds asked for in the window that have not failed. Takings for the day are
   * paid.card.cents + paid.cash.cents − refunds.cents.
   */
  refunds: {
    count: number;
    cents: number;
    cardCents: number;
    cashCents: number;
    items: (RefundDTO & { sessionId: string; label: string })[];
  };
  /**
   * Refunds nobody can confirm: the app has stopped trying (Square never answered, refused a
   * re-send, or holds a different refund under the same reference) and a manager has to look at
   * the payment in Square. NOT limited to the window: every such refund, whatever day it was asked
   * for, is on every day's summary until it has been dealt with. Oldest first. Each one is still
   * `pending` and still counted as refunded on its bill; `error` says what to do.
   */
  refundsOutstanding: {
    count: number;
    cents: number;
    items: (RefundDTO & { sessionId: string; label: string })[];
  };
  /**
   * `cents` is what was collected (settledCents), so cash matches the drawer. `roundingCents` is
   * cash collected minus the bills it settled (5c rounding; can be negative).
   * A bill closed with nothing to pay (discounted to $0 and marked paid: totalCents 0,
   * settledCents 0) is counted under neither: no money was taken. It is still in `paidItems`,
   * with whichever method staff tapped, so a manager can reverse it.
   */
  paid: { card: { count: number; cents: number }; cash: { count: number; cents: number; roundingCents: number } };
  /** Cash payments settled in the window that aren't in Square yet. `failed` of them need a manager. */
  squareCashOutstanding: { count: number; cents: number; failed: number };
  /** Every session settled in the window (for "Reverse paid", manager only). `totalCents` is the bill. */
  paidItems: (SummarySessionRow & {
    method: SettledMethod;
    via: SettledVia;
    settledAt: string;
    settledByName: string | null;
    settledCents: number;
    squareCash: SquareCashDTO | null;
    /** Same meaning as on SessionDTO. */
    refundedCents: number;
    refundable: { method: SettledMethod; maxCents: number } | null;
    canPrintReceipt: boolean;
  })[];
  unpaid: { count: number; cents: number; items: SummarySessionRow[] };
  outstandingOlder: { count: number; cents: number };
  voids: { count: number; items: (SummarySessionRow & { reason: string; voidedByName: string | null })[] };
  /** Flagged audit entries from the window, newest first: the ones still to look at and the ones a manager has checked. */
  attention: AttentionEntryDTO[];
  /**
   * The latest End of day close of this business day, in brief; null = not closed. The whole
   * record is `api.dayClose(date)`. `changedSinceClose`: what was billed or taken has moved since.
   */
  close: { closedAt: string; closedByName: string; varianceCents: number; changedSinceClose: boolean } | null;
}

export interface AttentionEntryDTO extends AuditEntryDTO {
  /** Set once a manager has marked the entry as checked. `at` is ISO. */
  checked: { at: string; byName: string | null } | null;
}

export interface SummarySessionRow {
  id: string;
  kind: BillKind;
  /** Table names for a table's bill; "Counter sale" or "Table 3 · share" otherwise (SessionDTO.label). */
  tableNames: string;
  /** Same as on SessionDTO. */
  customerName: string | null;
  note: string | null;
  openedAt: string;
  closedAt: string | null;
  billedMinutes: number | null;
  totalCents: number | null;
}

export type MarkPaidOutcome =
  /**
   * `amountCents` is what was collected (cash: rounded to 5c). `loyalty` is there when a member
   * was on the bill and loyalty is on: what paying it did, for the toast.
   */
  | { kind: "paid"; method: SettledMethod; via: SettledVia; amountCents: number; loyalty?: LoyaltyPaidDTO }
  /** A pending card checkout turned out to have completed — it's paid by card; don't take cash. */
  | { kind: "already_paid_by_card" };

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export interface AdminRateCardDTO {
  id: string;
  name: string;
  centsPerHour: number;
  daysOfWeek: number[];
  /** "HH:MM" local */
  startLocal: string;
  /** "HH:MM" local; "24:00" allowed */
  endLocal: string;
  priority: number;
  active: boolean;
}

export interface AdminStaffDTO {
  id: string;
  name: string;
  role: StaffRole;
  active: boolean;
}

export interface AdminDeviceDTO {
  id: string;
  label: string;
  enrolledAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

export interface AdminSettingsDTO {
  roundingMinutes: number;
  graceMinutes: number;
  minimumMinutes: number;
  timezone: string;
  /** "HH:MM" local */
  businessDayStart: string;
  terminalDeviceId: string | null;
  /** Send charges to Square as an itemised order (true) or as a single amount (false). */
  itemiseCharges: boolean;
}

export interface AdminProductDTO extends ProductDTO {
  /** false = no longer in the Square catalogue (kept so old bills still resolve). */
  active: boolean;
  sku: string | null;
  /** true when Square tracks stock for this item at our location. */
  tracked: boolean;
  /**
   * What one unit costs the venue, EX GST, in cents. Typed in by a manager (`api.adminSetCosts`);
   * never sent to Square. Null = not entered. Only ever sent to manager screens.
   */
  costCents: number | null;
}

/** How the app's stock updates to Square are going. */
export interface AdminStockDTO {
  /** ISO; when stock counts were last read from Square. null = never. */
  syncedAt: string | null;
  /** Why the last read of the counts failed, if it did. */
  lastError: string | null;
  /** Paid bills whose items haven't come off Square's stock yet. */
  pending: number;
  /** Stock updates Square refused or that kept failing. A manager can retry them. */
  failed: number;
  /** The most recent reason one failed. */
  lastMoveError: string | null;
}

export interface AdminDiscountDTO extends DiscountDTO {
  /** false = no longer in the Square catalogue, or no longer usable here (kept so old bills still say what it was). */
  active: boolean;
}

export interface AdminCatalogDTO {
  products: AdminProductDTO[];
  /** Every discount read from Square, by name, including ones no longer active. Read-only here. */
  discounts: AdminDiscountDTO[];
  /** ISO; null = never synced. */
  syncedAt: string | null;
  /** true when Square has a variable-price "Table hire" item to report table time against. */
  tableHireLinked: boolean;
  /** Why the last refresh from Square failed, if it did. */
  lastError: string | null;
  /** Set when an item's tax is added on top of its price in Square instead of included in it. */
  taxWarning: string | null;
  stock: AdminStockDTO;
}

export interface AdminStateDTO {
  manager: { id: string; name: string };
  catalog: AdminCatalogDTO;
  /** Cash payments (all time) not yet in Square, and the most recent reason one failed. */
  squareCash: { pending: number; failed: number; lastError: string | null };
  /** `publicToken`: what the table's printed QR code points at (`tableQrUrl` in lib/site/qr.ts). */
  tables: (TableDTO & { publicToken: string })[];
  rateCards: AdminRateCardDTO[];
  settings: AdminSettingsDTO;
  staff: AdminStaffDTO[];
  devices: AdminDeviceDTO[];
  /** null when Square isn't configured on the server. */
  squareEnvironment: "sandbox" | "production" | null;
  /** Enquiries from the public site's forms nobody has marked as dealt with yet. */
  openEnquiries: number;
}

/** An enquiry sent from one of the public site's forms. */
export interface EnquiryDTO {
  id: string;
  /** Which page's form: the functions page or the contact page. */
  kind: "functions" | "contact";
  /** ISO */
  createdAt: string;
  name: string;
  company: string | null;
  email: string;
  phone: string | null;
  /** "YYYY-MM-DD" on the venue's calendar, when they gave one. */
  preferredDate: string | null;
  groupSize: number | null;
  message: string | null;
  /** Set once a manager has marked it as dealt with. `at` is ISO. */
  handled: { at: string; byName: string | null } | null;
}

// ---------------------------------------------------------------------------
// Music: YouTube played by one of the iPads (AirPlayed to the Sonos), queued from the Music screen
// on any iPad (lib/server/tv.ts, docs/MUSIC.md). The "Tv" names and tv_* tables are from the first
// version, which played on a TV: "the player" is now whichever iPad staff chose.
// ---------------------------------------------------------------------------

/**
 * idle  — nothing to play (empty queue, no house playlist).
 * queue — playing a track staff added (`now.itemId`).
 * house — the queue is empty, so the house playlist is playing.
 */
export type TvMode = "idle" | "queue" | "house";

export type TvItemStatus = "queued" | "playing" | "played" | "skipped" | "failed" | "removed";

/** One YouTube video. The thumbnail comes from `thumbnailUrl(videoId)` in lib/domain/youtube.ts. */
export interface TvTrackDTO {
  videoId: string;
  title: string;
  channel: string | null;
  /** Seconds. null when YouTube didn't say (pasted links). */
  durationS: number | null;
}

export interface TvQueueItemDTO extends TvTrackDTO {
  id: string;
  status: TvItemStatus;
  /** ISO */
  addedAt: string;
  addedByName: string | null;
  /** ISO. When it stopped playing (played, skipped, failed) or was taken off the queue. */
  endedAt: string | null;
  /** Why it didn't play (status "failed"), staff-readable. */
  error: string | null;
}

/** GET /api/tv: everything the staff Music screen shows. */
export interface TvDTO {
  /** Server clock (ISO), to work out how far into the track the player is now. */
  serverNow: string;
  mode: TvMode;
  /**
   * What's on. null when idle, and in house mode until the player says which track it's on.
   * `positionS` was the playhead at `positionAt` (ISO): while playing and not paused, add the
   * time since. Both null before the player has reported.
   */
  now:
    | (Omit<TvTrackDTO, "title"> & {
        title: string | null;
        /** The queue item (mode "queue"); null for a house track. */
        itemId: string | null;
        addedByName: string | null;
        positionS: number | null;
        positionAt: string | null;
      })
    | null;
  paused: boolean;
  /** 0–100 */
  volume: number;
  /** Waiting to play, in play order. */
  queue: TvQueueItemDTO[];
  /** The last 10 that finished (played, skipped or failed), newest first. */
  recent: TvQueueItemDTO[];
  /** Plays whenever the queue is empty. */
  house: { playlistId: string; title: string | null } | null;
  /** The iPad that plays the music. Compare `deviceId` with `MeDTO.device.id` to know if it's this one. */
  player: {
    /** null: no iPad has been chosen (nothing plays until one is). */
    deviceId: string | null;
    deviceLabel: string | null;
    /** The chosen iPad has checked in within the last 45 s (it has the app open). */
    online: boolean;
    /** ISO */
    lastSeenAt: string | null;
    /** What the player says is stopping it (e.g. the video needs a tap). Staff-readable. */
    error: string | null;
  };
  /** YOUTUBE_API_KEY is set, so search works. Without it, staff paste links. */
  searchEnabled: boolean;
  /** Customers can send song requests from the QR pages (staff switch this on the Music screen). */
  requestsOpen: boolean;
  /** Song requests from customers waiting for staff, oldest first. Ones left over 3 hours drop off. */
  requests: SongRequestDTO[];
}

/** A customer's song request, waiting for staff to approve (it then joins the queue) or decline. */
export interface SongRequestDTO {
  id: string;
  /** ISO */
  createdAt: string;
  videoId: string;
  title: string;
  channel: string | null;
  durationS: number | null;
  /** The table whose QR code it came from; null for the general song request code. */
  tableName: string | null;
}

/** GET/POST /api/tv/player: what the player iPad needs to play. */
export interface TvPlayerDTO {
  /**
   * The iPad chosen to play. Only that device plays: on any other, the player stays off. Player
   * calls from any other device change nothing and just answer with this.
   */
  playerDeviceId: string | null;
  mode: TvMode;
  /** mode "queue": the item to play. Report its end with `next(item.id, …)`. */
  item: (TvTrackDTO & { id: string }) | null;
  /** Seconds into `item` to start at: non-zero when the player reloads mid-track. */
  startAtS: number;
  /**
   * The house playlist, in every mode, so the player sees it change. `index` is the playlist
   * position to start at when the house playlist (re)starts.
   */
  house: { playlistId: string; index: number } | null;
  /** The next few queued tracks. */
  upNext: TvTrackDTO[];
  queuedCount: number;
  paused: boolean;
  /** 0–100 */
  volume: number;
  /**
   * Goes up by one each time staff tap Skip or Play now. The player remembers the value it started
   * with and skips once each time it sees a higher one.
   */
  skipSeq: number;
}

// ---------------------------------------------------------------------------
// Profit (manager only)
// ---------------------------------------------------------------------------

/**
 * One product (or one custom charge name) sold in the report's dates. Money "ex GST" has the GST
 * taken out of taxed lines (price × 10/11) so it can be set against a cost, which is ex GST.
 * A line's cost is the cost copied onto the bill when it was sold, else the product's cost now;
 * a line with neither is "uncosted" and is left out of `costCents` and `profitCents`.
 */
export interface ProfitLineDTO {
  /** Null for a custom charge (grouped by the name staff typed). */
  productId: string | null;
  name: string;
  quantity: number;
  /** What it sold for, GST included. */
  salesCents: number;
  salesExGstCents: number;
  /** How many of `quantity` have no cost. 0 = the figures below cover every one sold. */
  uncostedQuantity: number;
  /** Cost of the ones that have a cost. */
  costCents: number;
  /** Ex-GST sales of the ones that have a cost, less `costCents`. */
  profitCents: number;
  /** Profit as a share of those ex-GST sales, in basis points (2500 = 25%). Null when none has a cost. */
  marginBps: number | null;
}

export interface ProfitReportDTO {
  /** The business date running now, YYYY-MM-DD. Work "yesterday" and "this month" out from this, not from the device's clock. */
  today: string;
  /** Business dates, both included, YYYY-MM-DD. */
  from: string;
  to: string;
  /** Biggest profit first; uncosted lines last. Same bills as the daily summary's "items sold". */
  lines: ProfitLineDTO[];
  /** The lines added up. `marginBps` is over the costed sales only. */
  items: {
    quantity: number;
    salesCents: number;
    salesExGstCents: number;
    uncostedQuantity: number;
    /** Ex-GST sales that have no cost against them. */
    uncostedSalesExGstCents: number;
    costCents: number;
    profitCents: number;
    marginBps: number | null;
  };
  /** Table time billed in the dates (nothing is set against it), GST included and ex GST. */
  table: { cents: number; exGstCents: number };
  /** Discounts given on those bills. They come off the bill, not off any one item, so they are not in the lines. */
  discountCents: number;
  /** What the stock Square counts is worth at cost, right now (not for the dates). */
  stock: { costCents: number; units: number; uncostedProducts: number };
}

// ---------------------------------------------------------------------------
// End of day
// ---------------------------------------------------------------------------

/** A business day's figures: the same numbers as the daily summary, flattened so they can be kept. */
export interface DayCloseTotals {
  sessionCount: number;
  billedMinutes: number;
  billedCents: number;
  tableCents: number;
  itemsCents: number;
  discountCents: number;
  writtenOffCents: number;
  cardCount: number;
  cardCents: number;
  cashCount: number;
  /** Cash collected (rounded to 5c), so it matches the drawer. */
  cashCents: number;
  cashRoundingCents: number;
  refundCount: number;
  refundCents: number;
  refundCardCents: number;
  refundCashCents: number;
  /** card + cash − refunds. */
  takingsCents: number;
  /** Bills closed that day and still not paid. */
  unpaidCount: number;
  unpaidCents: number;
  /** Bills from earlier days still not paid. */
  olderUnpaidCount: number;
  olderUnpaidCents: number;
  voidCount: number;
}

/** One time a business day was closed. Never changes once written. */
export interface DayCloseDTO {
  id: string;
  /** YYYY-MM-DD */
  businessDate: string;
  /** 1 = the day's first close; higher = it was closed again. */
  seq: number;
  closedAt: string;
  closedByName: string;
  /** The manager who approved closing it again; null on a first close. */
  approvedByName: string | null;
  deviceLabel: string | null;
  floatCents: number;
  /** Where the float came from: the count when the day opened, or null when it was typed at close. */
  floatCounted: { at: string; byName: string } | null;
  /** Cash paid into and out of the drawer that day (voided ones left out), as they stood at close. */
  paidInCents: number;
  paidOutCents: number;
  countedCashCents: number;
  /** floatCents + cash taken − cash refunded + paid in − paid out, at the moment of closing. */
  expectedCashCents: number;
  /** counted − expected. Negative = short. */
  varianceCents: number;
  /** Face value in cents → how many, when the cash was counted by note and coin. */
  cashCounts: Record<string, number> | null;
  note: string | null;
  /** Why it was closed again. */
  reason: string | null;
  totals: DayCloseTotals;
}

/** One count of the float when a business day opened. Never changes once written. */
export interface DayOpenDTO {
  id: string;
  /** YYYY-MM-DD */
  businessDate: string;
  /** 1 = the day's first count; higher = recounted (a manager approved, with a reason). */
  seq: number;
  /** ISO */
  openedAt: string;
  openedByName: string;
  approvedByName: string | null;
  deviceLabel: string | null;
  floatCents: number;
  note: string | null;
  /** Why it was recounted. null on the first count. */
  reason: string | null;
}

export type CashMovementKind = "in" | "out";

/** Cash put into ("in") or taken out of ("out") the drawer, other than a sale or refund. */
export interface CashMovementDTO {
  id: string;
  kind: CashMovementKind;
  /** Always positive; `kind` says which way. */
  amountCents: number;
  reason: string;
  /** ISO */
  at: string;
  byName: string;
  deviceLabel: string | null;
  /** Set once a manager voids it; a voided movement no longer counts. */
  voided: { at: string; byName: string; approvedByName: string; reason: string } | null;
}

/** What the End of day screen needs for one business day. */
export interface DayCloseStateDTO {
  /** YYYY-MM-DD */
  businessDate: string;
  /** true when this is the business day that is running now. */
  isCurrent: boolean;
  timezone: string;
  /** ISO; the day's window. */
  from: string;
  to: string;
  /** The day's figures right now. */
  totals: DayCloseTotals;
  /**
   * The float to start the close form with: the day's opening count when there is one (and then
   * the close must use exactly that), else this day's last close, else the last float anyone
   * counted or closed, else $200.
   */
  suggestedFloatCents: number;
  /**
   * totals.cashCents − totals.refundCashCents + paidInCents − paidOutCents. Add the float for what
   * should be in the drawer. Send it back as `expectedCashMovementCents` when closing.
   */
  cashMovementCents: number;
  /** The float count that stands for this day (the latest), or null when the day wasn't opened. */
  opening: DayOpenDTO | null;
  /** Every count of this day's float, newest first. */
  opens: DayOpenDTO[];
  /** true when the float has been counted already: counting it again needs a manager PIN and a reason. */
  openNeedsManager: boolean;
  /**
   * false for a day that is over and was never opened: a day can only be opened while it is
   * running, so an earlier day's float is typed when it is closed instead.
   */
  canOpen: boolean;
  /** Paid in and paid out in this day's window, oldest first, voided ones included. */
  movements: CashMovementDTO[];
  /** Sums of the movements that count (not voided). */
  paidInCents: number;
  paidOutCents: number;
  /**
   * Tables still running or paused. The day can't be closed while there are any (current day only;
   * always empty for an earlier day).
   */
  running: { sessionId: string; label: string; customerName: string | null }[];
  /** Not blockers, but worth sorting out before going home. Staff-readable sentences. */
  warnings: string[];
  /** Every time this day was closed, newest first. Empty = not closed yet. */
  closes: DayCloseDTO[];
  /**
   * true when closing this day takes a manager PIN and a reason: it is already closed, or it is
   * older than yesterday. Use this, not `closes.length`, to decide whether to ask for them.
   */
  needsManager: boolean;
  /** true when the day is closed and its figures have moved since the last close. */
  changedSinceClose: boolean;
}

export interface PairingCodeDTO {
  codeId: string;
  code: string;
  /** ISO; codes expire 5 minutes after creation */
  pairBy: string | null;
  status: "UNKNOWN" | "UNPAIRED" | "PAIRED" | "EXPIRED";
  deviceId: string | null;
}

// ---------------------------------------------------------------------------
// Public: the QR code pages customers open on their phones (no sign-in). lib/site/songs-api.ts
// calls these; lib/server/song-requests.ts and lib/server/table-page.ts answer.
// A printed code points at a table, never at a bill, and anyone who keeps a photo of it can open
// it later, so a table page shows the time and the amount owed and nothing else about the bill.
// ---------------------------------------------------------------------------

/** GET /api/public/table/[token] */
export interface PublicTableDTO {
  /** Server clock (ISO): `elapsedS` and `amountCents` are as at this moment. */
  serverNow: string;
  tableName: string;
  /** null: nothing is running on this table right now. */
  bill: {
    /** running: the clock is going. paused. stopped: waiting to be paid. */
    state: "running" | "paused" | "stopped";
    /** Seconds played so far. While running, add the seconds since `serverNow`. */
    elapsedS: number;
    /** What's owed: table time plus anything added, less any discount. Re-fetch for a fresh figure. */
    amountCents: number;
  } | null;
}

/** The music, as a customer's phone sees it. */
export interface PublicMusicDTO {
  /** Staff are taking requests right now. */
  requestsOpen: boolean;
  /** Searching works right now. When false, pasting a YouTube link still does. */
  searchEnabled: boolean;
  /** What's playing, while an iPad is actually playing it. */
  nowPlaying: { videoId: string; title: string; channel: string | null } | null;
}

/**
 * waiting    — staff haven't looked at it yet.
 * queued     — approved and in line (`ahead` tracks before it, counting the one playing).
 * playing    — on now.
 * played     — it played.
 * not_played — declined, left too long, or taken off the queue before it played.
 */
export type PublicRequestStatus = "waiting" | "queued" | "playing" | "played" | "not_played";

export interface PublicSongRequestDTO {
  id: string;
  videoId: string;
  title: string;
  channel: string | null;
  status: PublicRequestStatus;
  ahead: number | null;
}

// ---------------------------------------------------------------------------
// Loyalty: every N visits earns a reward (docs/BATCH4-SPEC.md, lib/server/loyalty.ts).
// A member is a mobile number and a first name. The number is never sent whole to a screen.
// ---------------------------------------------------------------------------

export interface LoyaltySettingsDTO {
  on: boolean;
  /** Visits per reward (2–50). */
  visits: number;
  /** A table's bill must have at least this many billed minutes to count as a visit (0–600). */
  minMinutes: number;
  /** What the reward is called. It goes on the bill as the discount's name (1–60 characters). */
  rewardName: string;
  /** What the reward takes off a bill ($1 to $1,000). */
  rewardCents: number;
}

export interface LoyaltyMemberDTO {
  id: string;
  name: string;
  /** "04xx xxx 123": the last three digits only. "" for a member who has been removed. */
  phoneMasked: string;
  /** Visits banked: the sum of the member's ledger. Negative is possible after a manager's adjustment. */
  balance: number;
  /** Visits per reward right now (LoyaltySettingsDTO.visits), so "7 of 10" needs nothing else. */
  target: number;
  /**
   * How many rewards the member can put on a bill right now: what the balance covers, less the
   * ones already sitting on unpaid bills. "Use it" is offered when this is above 0.
   */
  rewardsReady: number;
  /** A visit has already been counted for the business day running now: another bill today earns nothing. */
  countedToday: boolean;
}

/**
 * What paying a bill did for its member.
 *   visit           — a visit was counted
 *   redeemed        — the reward on the bill was used (a bill that uses a reward earns no visit)
 *   already_counted — the member already had a visit today
 *   too_short       — fewer billed minutes than a visit needs
 */
export type LoyaltyOutcome = "visit" | "redeemed" | "already_counted" | "too_short";

/** In the answer to `api.markPaid`: enough for "Visit 8 of 10 counted" / "Free hour used". */
export interface LoyaltyPaidDTO {
  outcome: LoyaltyOutcome;
  memberName: string;
  /** After this bill. */
  balance: number;
  target: number;
  rewardName: string;
}

export interface SessionLoyaltyDTO {
  member: LoyaltyMemberDTO;
  /** The bill's discount is this member's reward (`SessionDTO.discount` is it). Taking the discount off gives the reward back. */
  rewardOnBill: boolean;
  /** Once the bill is paid: what paying it did. Null before then, and if loyalty was off. */
  outcome: LoyaltyOutcome | null;
}

/** A member on the Admin → Loyalty list. */
export interface AdminLoyaltyMemberDTO extends LoyaltyMemberDTO {
  rewardsUsed: number;
  /** ISO; when their last visit was counted. */
  lastVisitAt: string | null;
  createdAt: string;
  createdByName: string;
  /** Set once the member has been removed at their request. Their name reads "Removed". */
  removed: { at: string; byName: string; reason: string } | null;
}

/** One row of a member's ledger. */
export interface LoyaltyEventDTO {
  id: string;
  kind: "visit" | "redeem" | "reverse" | "adjust";
  delta: number;
  at: string;
  /** Who put the member (or the reward) on the bill, reversed it, or made the adjustment. */
  byName: string | null;
  approvedByName: string | null;
  reason: string | null;
  /** The bill it came from, and what to call it ("Table 3"). Null for an adjustment. */
  sessionId: string | null;
  billLabel: string | null;
  /** A later `reverse` row undid this one. */
  reversed: boolean;
}

/**
 * The watch list: visits each staff member has put on members in the last 30 days. `flagged` lists
 * members who got 5 or more of their visits from that one staff member in that time.
 */
export interface LoyaltyWatchRowDTO {
  staffId: string;
  staffName: string;
  visits: number;
  flagged: { memberId: string; memberName: string; visits: number }[];
}

/** GET /api/admin/loyalty */
export interface AdminLoyaltyDTO {
  settings: LoyaltySettingsDTO;
  /** Members who haven't been removed. */
  memberCount: number;
  /** Up to 100 members matching the search, most recent visit first. */
  members: AdminLoyaltyMemberDTO[];
  /** Staff with visits in the last 30 days, most first. */
  watch: LoyaltyWatchRowDTO[];
}

// ---------------------------------------------------------------------------
// Comps: single and double elimination, run from the staff app (docs/BATCH4-SPEC.md,
// lib/server/comps.ts). The bracket itself is worked out by lib/comps.
// ---------------------------------------------------------------------------

/**
 *   scheduled — taking names; not drawn
 *   running   — drawn
 *   finished / cancelled — over
 */
export type CompStatus = "scheduled" | "running" | "finished" | "cancelled";

export interface CompSummaryDTO {
  id: string;
  name: string;
  /** ISO */
  startsAt: string;
  format: CompFormat;
  status: CompStatus;
  /** 0 = free to enter. */
  entryFeeCents: number;
  /** Shown on the public site. */
  listed: boolean;
  /** Players who are in (not withdrawn). */
  playerCount: number;
  /** Once there is a champion. */
  winnerName: string | null;
}

/**
 * Where a player's entry fee stands.
 *   free    — the comp has no fee
 *   unpaid  — nothing charged yet, or the sale it was on was voided or refunded in full
 *   on_bill — on a bill that hasn't been paid (`feeSessionId` is the bill)
 *   paid    — on a paid bill. A sale with entry fees can't be discounted or split, so a paid
 *             bill means the fee was collected. A part refund leaves its players paid.
 *   waived  — a manager let them in without paying
 */
export type CompFeeState = "free" | "unpaid" | "on_bill" | "paid" | "waived";

export interface CompPlayerDTO {
  id: string;
  name: string;
  /** 1…n in the draw that stands. Null = not in it. */
  seed: number | null;
  withdrawn: boolean;
  fee: CompFeeState;
  /** The bill the entry fee is on (on_bill or paid). */
  feeSessionId: string | null;
  /** Where they finished, once that is decided. Players who went out in the same round share a place. */
  place: number | null;
}

export interface CompSideDTO {
  playerId: string | null;
  /** The player's name. Null while the side isn't known, and for a bye. */
  name: string | null;
  bye: boolean;
  /** While the side isn't known: where it comes from, e.g. "Winner of W1-3". */
  from: string | null;
  frames: number | null;
}

export interface CompMatchDTO {
  id: string;
  /** "W1-3": bracket, round, slot (lib/comps `matchCode`). */
  code: string;
  bracket: "W" | "L" | "GF";
  round: number;
  slot: number;
  /** "Semi-final", "Losers' round 2", "Grand final"… */
  roundName: string;
  status: MatchStatus;
  /** Frames needed to win this match. */
  raceTo: number;
  a: CompSideDTO;
  b: CompSideDTO;
  winner: Side | null;
  walkover: boolean;
  /** The table it is on, or was played on. */
  table: { id: string; name: string } | null;
  /** A played result that a manager can still change (nothing after it has started). */
  canChangeResult: boolean;
}

export interface CompHoldDTO {
  tableId: string;
  tableName: string;
  /** The match on the table now. Null = free for the next match, and can be released. */
  matchId: string | null;
}

/** A prize paid out of the drawer (a paid out). */
export interface CompPrizeDTO {
  /** The cash movement's id. */
  id: string;
  place: number;
  playerId: string;
  playerName: string;
  amountCents: number;
  at: string;
  byName: string;
  /** A manager voided the paid out (End of day → Cash drawer). It no longer counts. */
  voided: boolean;
}

export interface CompDTO extends CompSummaryDTO {
  raceTo: number;
  finalRaceTo: number;
  /** Double elimination: the final is played again if the losers' bracket winner takes it. */
  gfReset: boolean;
  /** Everyone who was added, in the order they were added, withdrawn players included. */
  players: CompPlayerDTO[];
  /** The draw that stands, in bracket order: byes and the unneeded reset final included. Empty before the draw. */
  matches: CompMatchDTO[];
  holds: CompHoldDTO[];
  prizes: CompPrizeDTO[];
  /** Entry fees on paid bills, less anything refunded on those bills. */
  poolCents: number;
  /** Prizes paid out that haven't been voided. */
  paidOutCents: number;
  /** Places decided so far, best first. */
  placings: { place: number; playerIds: string[]; names: string[] }[];
  /** Drawn, and no match has been started: the draw can be done again or undone. */
  canRedraw: boolean;
}

/** On the floor: a table held for a comp, and the match on it. */
export interface FloorCompHoldDTO {
  tableId: string;
  compId: string;
  compName: string;
  match: { id: string; code: string; roundName: string; aName: string; bName: string; raceTo: number } | null;
}

// --- Public: /comps and /comps/[id] on the public site. Display names only, never a phone. ---

export interface PublicCompSummaryDTO {
  id: string;
  name: string;
  startsAt: string;
  format: CompFormat;
  entryFeeCents: number;
  /** A cancelled or unlisted comp is never sent. */
  status: "scheduled" | "running" | "finished";
  playerCount: number;
  winnerName: string | null;
}

/** What the /comps page lists. */
export interface PublicCompsDTO {
  /** Scheduled and running comps, soonest first. */
  upcoming: PublicCompSummaryDTO[];
  /** The last 5 finished comps, newest first. */
  results: PublicCompSummaryDTO[];
}

export interface PublicCompSideDTO {
  name: string | null;
  /** While the side isn't known: "Winner of W1-3". */
  from: string | null;
  frames: number | null;
}

/** A match on the public bracket. Byes and the unneeded reset final are left out. */
export interface PublicCompMatchDTO {
  code: string;
  bracket: "W" | "L" | "GF";
  round: number;
  slot: number;
  roundName: string;
  status: "waiting" | "ready" | "on_table" | "done";
  raceTo: number;
  a: PublicCompSideDTO;
  b: PublicCompSideDTO;
  winner: Side | null;
  walkover: boolean;
  /** While it's on a table. */
  tableName: string | null;
}

/** GET /api/public/comps/[id] */
export interface PublicCompDTO extends PublicCompSummaryDTO {
  /** Server clock (ISO). */
  serverNow: string;
  raceTo: number;
  finalRaceTo: number;
  /** Players who are in, in seed order once drawn, else the order they entered. */
  players: string[];
  /** Empty before the draw. */
  matches: PublicCompMatchDTO[];
  placings: { place: number; names: string[] }[];
}
