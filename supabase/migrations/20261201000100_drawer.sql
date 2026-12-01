-- The cash drawer, kept by the app.
--
-- Square's Cash Drawers API only reads drawer shifts: it can't start one, set the float or record
-- a paid in/out. Cash sales already go to Square through the Payments API (square-cash.ts), which
-- puts them in no drawer shift at all, so Square POS cash management never matched the drawer. The
-- app keeps the drawer instead: the float counted when the day opens, cash paid in and out during
-- the day, and the count at close (day_closes).
--
--   expected in drawer = float + cash sales − cash refunds + paid in − paid out
--
-- Apply BEFORE deploying the code that reads it (the floor and End of day screens select from
-- these tables).

-- ---------------------------------------------------------------------------
-- The float, counted when a business day opens
-- ---------------------------------------------------------------------------

create table public.day_opens (
  id              uuid primary key default gen_random_uuid(),
  -- The business day it opened (the local date it started on).
  business_date   date not null,
  -- 1 for the day's first count, 2 if it was recounted… The highest is the one that stands.
  seq             integer not null check (seq >= 1),
  opened_at       timestamptz not null default now(),
  opened_by       uuid not null references public.staff (id),
  -- The manager who entered their PIN. Required to recount: lowering the float after the fact
  -- would hide cash missing from the drawer.
  approved_by     uuid references public.staff (id),
  device_label    text,
  float_cents     integer not null check (float_cents between 0 and 10000000 and float_cents % 5 = 0),
  note            text check (note is null or length(note) <= 500),
  -- Why it was recounted. Null on the first count.
  reason          text check (reason is null or length(btrim(reason)) between 3 and 500),
  created_at      timestamptz not null default now(),
  unique (business_date, seq),
  constraint day_opens_recount_is_approved check (seq = 1 or (approved_by is not null and reason is not null))
);

create trigger day_opens_no_update before update on public.day_opens
  for each row execute function public.forbid_mutation('a float count is never changed; recount it instead');
create trigger day_opens_no_delete before delete on public.day_opens
  for each row execute function public.forbid_mutation('a float count is never deleted');
create trigger day_opens_no_truncate before truncate on public.day_opens
  for each statement execute function public.forbid_mutation('a float count is never deleted');

-- The floor shows "count the float" until the day is opened, on every iPad.
create trigger day_opens_broadcast after insert on public.day_opens
  for each statement execute function public.broadcast_floor_change();

revoke all on public.day_opens from anon, authenticated;
revoke update, delete, truncate on public.day_opens from service_role;
grant select, insert on public.day_opens to timer_app;
alter table public.day_opens enable row level security;
create policy timer_app_select on public.day_opens for select to timer_app using (true);
create policy timer_app_insert on public.day_opens for insert to timer_app with check (true);

-- ---------------------------------------------------------------------------
-- Cash paid in and out of the drawer
-- ---------------------------------------------------------------------------

create table public.cash_movements (
  -- Made by the iPad, so a retried request finds the row it already wrote instead of adding another.
  id                uuid primary key,
  kind              text not null check (kind in ('in', 'out')),
  amount_cents      integer not null check (amount_cents between 5 and 1000000 and amount_cents % 5 = 0),
  reason            text not null check (length(btrim(reason)) between 3 and 200),
  -- Counts on the business day this falls in. Always now(): nothing is back-dated.
  at                timestamptz not null default now(),
  created_by        uuid not null references public.staff (id),
  device_label      text,
  -- A mistake is voided, never deleted or edited. All four are set together, once.
  voided_at         timestamptz,
  voided_by         uuid references public.staff (id),
  void_approved_by  uuid references public.staff (id),
  void_reason       text check (void_reason is null or length(btrim(void_reason)) between 3 and 500),
  constraint cash_movements_void_complete check (
    (voided_at is null and voided_by is null and void_approved_by is null and void_reason is null)
    or (voided_at is not null and voided_by is not null and void_approved_by is not null and void_reason is not null)
  )
);
create index cash_movements_by_at on public.cash_movements (at);

-- The only change ever made to a row is voiding it, once.
create function public.cash_movements_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.voided_at is not null then
    raise exception 'UPDATE on public.cash_movements is not permitted (it is already voided).'
      using errcode = 'insufficient_privilege';
  end if;
  if (new.id, new.kind, new.amount_cents, new.reason, new.at, new.created_by, new.device_label)
     is distinct from (old.id, old.kind, old.amount_cents, old.reason, old.at, old.created_by, old.device_label) then
    raise exception 'UPDATE on public.cash_movements is not permitted (void it and record it again).'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger cash_movements_guard before update on public.cash_movements
  for each row execute function public.cash_movements_guard();
create trigger cash_movements_no_delete before delete on public.cash_movements
  for each row execute function public.forbid_mutation('a cash movement is never deleted; void it');
create trigger cash_movements_no_truncate before truncate on public.cash_movements
  for each statement execute function public.forbid_mutation('a cash movement is never deleted');

-- Deliberately no floor-broadcast trigger: nothing on the floor shows it. The close checks the
-- figures it was shown (expectedCashMovementCents), so a paid out made mid-count is caught there.

revoke all on public.cash_movements from anon, authenticated;
revoke update, delete, truncate on public.cash_movements from service_role;
grant select, insert on public.cash_movements to timer_app;
grant update (voided_at, voided_by, void_approved_by, void_reason) on public.cash_movements to timer_app;
alter table public.cash_movements enable row level security;
create policy timer_app_select on public.cash_movements for select to timer_app using (true);
create policy timer_app_insert on public.cash_movements for insert to timer_app with check (true);
create policy timer_app_void on public.cash_movements for update to timer_app using (voided_at is null) with check (true);

-- ---------------------------------------------------------------------------
-- What a close used
-- ---------------------------------------------------------------------------

-- expected_cash_cents now also adds paid in and takes off paid out. Existing closes had neither.
alter table public.day_closes
  -- The float count the close used. Null when the float was typed at close (the day wasn't opened).
  add column day_open_id     uuid references public.day_opens (id),
  add column paid_in_cents   integer not null default 0 check (paid_in_cents between 0 and 100000000),
  add column paid_out_cents  integer not null default 0 check (paid_out_cents between 0 and 100000000);
