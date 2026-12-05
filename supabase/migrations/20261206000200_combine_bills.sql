-- Combining bills: one bill put on another, so two tables (or a table and a counter sale) are paid
-- as one (lib/server/sessions.ts combineBills / uncombineBill).
--
-- Nothing is moved or rewritten. The bill that was put on another keeps its own times, items,
-- discount and total; it only stops being payable on its own:
--
--   * its status becomes 'combined' and `combined_into` names the bill it is on;
--   * the bill it is on adds that amount to what it owes, as `combined_cents`.
--
-- The bill identity, kept by the application (repriceBill), is now
--
--     total_cents = table time + items_cents - discount_cents - split_off_cents + combined_cents
--
-- A discount is still worked out on a bill's own table time and items, so putting bills together
-- never changes what any of them comes to: the bill that is paid is exactly the bills added up.
--
-- When the bill it is on is paid, a combined bill becomes 'paid' with it (same method and time,
-- settled_cents 0: the money was collected on the other bill). Reversing that payment makes it
-- 'combined' again; taking it back off makes it 'awaiting_payment' again. If a manager has to void
-- the bill it is on with it still there, it is void with it, and still says which bill that was.
--
-- Additive for the release that is live when this runs: the new columns are nullable or have a
-- default, and no existing row has the new status.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

alter table public.sessions
  -- On a bill that was put on another: that bill. Stays set once the two are paid.
  add column combined_into uuid references public.sessions (id),
  -- On the bill others were put on: the sum of what they brought (each one's own total).
  add column combined_cents integer not null default 0 check (combined_cents >= 0),

  add constraint sessions_combined_has_target check (status <> 'combined' or combined_into is not null),
  -- Only a bill waiting on another bill's payment, paid by it, or written off with it points at one.
  add constraint sessions_combined_into_status check (combined_into is null or status in ('combined', 'paid', 'void')),
  add constraint sessions_not_combined_into_itself check (combined_into is distinct from id),
  -- A combined bill was stopped and totalled first, and has left its table.
  add constraint sessions_combined_is_priced check (
    status <> 'combined' or (closed_at is not null and billed_minutes is not null and total_cents is not null)),
  add constraint sessions_combined_has_no_table check (status <> 'combined' or current_table_id is null),
  -- One level only: a bill that is on another can't have bills on it.
  add constraint sessions_combined_is_flat check (combined_into is null or combined_cents = 0);

create index sessions_combined_into on public.sessions (combined_into) where combined_into is not null;
