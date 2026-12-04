-- Loyalty (visits) and comps (brackets). docs/BATCH4-SPEC.md.
--
-- Loyalty
--   * settings.loyalty_*: whether it's on, visits per reward, the shortest bill that counts, and
--     what the reward is called and worth.
--   * loyalty_members: a mobile number and a first name. Never deleted: a member who asks to be
--     forgotten has the phone cleared and the name replaced.
--   * loyalty_events: the ledger. Append-only, like audit_log. A member's balance is the sum of
--     `delta`. Nothing is ever edited: a reversed bill writes a `reverse` row.
--   * sessions.loyalty_member_id: the member a bill belongs to (and loyalty_attached_by: who said so).
--     sessions.loyalty_reward: the bill's discount IS the member's reward (a hold until it's paid).
--     sessions.loyalty_outcome: what paying the bill did.
--
-- Comps
--   * comps: one comp night. comp_players: who's in it. comp_matches: the bracket, as the engine
--     in lib/comps worked it out (rows of an abandoned draw stay, under an older `draw` number).
--   * comp_tables: tables held for a comp. A held table can't be started.
--   * session_items.comp_player_id: the entry-fee line a player's fee was charged on.
--   * cash_movements.comp_*: a prize paid out of the drawer.
--
-- Broadcasts: a data-less "changed" ping on the "comps" topic. Holds and matches going on or off a
-- table also ping the floor, because the floor card shows them.
--
-- Additive only: the release that is live when this runs never reads these columns or tables, and
-- every new column on an existing table is nullable or has a default, so its inserts still work.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- 1. Loyalty
-- ---------------------------------------------------------------------------

alter table public.settings
  add column loyalty_on            boolean not null default false,
  add column loyalty_visits        integer not null default 10 check (loyalty_visits between 2 and 50),
  add column loyalty_min_minutes   integer not null default 60 check (loyalty_min_minutes between 0 and 600),
  -- Goes on the bill as the discount's name, so it shares that column's 60-character limit.
  add column loyalty_reward_name   text not null default 'Free hour' check (length(btrim(loyalty_reward_name)) between 1 and 60),
  add column loyalty_reward_cents  integer not null default 2500 check (loyalty_reward_cents between 100 and 100000);

create table public.loyalty_members (
  id                  uuid primary key default gen_random_uuid(),
  -- An Australian mobile, digits only: 04XXXXXXXX. Null only once the member has been removed.
  phone               text check (phone ~ '^04[0-9]{8}$'),
  name                text not null check (length(btrim(name)) between 1 and 40),
  created_at          timestamptz not null default now(),
  created_by          uuid not null references public.staff (id),
  updated_at          timestamptz not null default now(),
  -- Removed at the customer's request. All four are set together, once, and the phone is cleared.
  removed_at          timestamptz,
  removed_by          uuid references public.staff (id),
  remove_approved_by  uuid references public.staff (id),
  remove_reason       text check (remove_reason is null or length(btrim(remove_reason)) between 3 and 500),
  constraint loyalty_members_removed_complete check (
    (removed_at is null and removed_by is null and remove_approved_by is null and remove_reason is null and phone is not null)
    or (removed_at is not null and removed_by is not null and remove_approved_by is not null and remove_reason is not null and phone is null)
  )
);
-- One member per number. A removed member has no number, so the number can join again.
create unique index loyalty_members_phone_key on public.loyalty_members (phone) where phone is not null;
create index loyalty_members_by_name on public.loyalty_members (lower(name));

create trigger loyalty_members_touch before update on public.loyalty_members
  for each row execute function public.touch_updated_at();
create trigger loyalty_members_no_delete before delete on public.loyalty_members
  for each row execute function public.forbid_mutation('a member is never deleted; remove them instead');
create trigger loyalty_members_no_truncate before truncate on public.loyalty_members
  for each statement execute function public.forbid_mutation('a member is never deleted');

create table public.loyalty_events (
  id             uuid primary key default gen_random_uuid(),
  member_id      uuid not null references public.loyalty_members (id),
  --   visit   +1         a qualifying bill was paid
  --   redeem  −N         a bill carrying the member's reward was paid (N = visits per reward then)
  --   reverse −(delta)   the bill was reversed: undoes the row in `reverses`
  --   adjust  ± any      a manager, with a reason
  kind           text not null check (kind in ('visit', 'redeem', 'reverse', 'adjust')),
  delta          integer not null check (delta <> 0 and delta between -1000 and 1000),
  session_id     uuid references public.sessions (id),
  reverses       uuid references public.loyalty_events (id),
  -- The business day a visit counts on (one visit a member a day).
  business_date  date,
  -- visit: who put the member on the bill. redeem: who put the reward on it. reverse: who
  -- reversed the bill. adjust: who was on the iPad.
  staff_id       uuid references public.staff (id),
  approved_by    uuid references public.staff (id),
  device_label   text,
  reason         text check (reason is null or length(btrim(reason)) between 3 and 500),
  created_at     timestamptz not null default now(),
  constraint loyalty_events_shape check (
    case kind
      when 'visit'   then delta = 1 and session_id is not null and business_date is not null and reverses is null
      when 'redeem'  then delta < 0 and session_id is not null and reverses is null
      when 'reverse' then reverses is not null and session_id is not null
      when 'adjust'  then approved_by is not null and reason is not null and session_id is null and reverses is null
    end
  )
);
create index loyalty_events_by_member on public.loyalty_events (member_id, created_at);
create index loyalty_events_by_session on public.loyalty_events (session_id) where session_id is not null;
create index loyalty_events_visits_by_day on public.loyalty_events (member_id, business_date) where kind = 'visit';
-- A row is undone at most once.
create unique index loyalty_events_reversed_once on public.loyalty_events (reverses) where reverses is not null;

create trigger loyalty_events_no_update before update on public.loyalty_events
  for each row execute function public.forbid_mutation('the loyalty ledger is append-only');
create trigger loyalty_events_no_delete before delete on public.loyalty_events
  for each row execute function public.forbid_mutation('the loyalty ledger is append-only');
create trigger loyalty_events_no_truncate before truncate on public.loyalty_events
  for each statement execute function public.forbid_mutation('the loyalty ledger is append-only');

alter table public.sessions
  add column loyalty_member_id   uuid references public.loyalty_members (id),
  -- Who put the member on the bill. The visit is recorded against them (see the watch list).
  add column loyalty_attached_by uuid references public.staff (id),
  add column loyalty_reward      boolean not null default false,
  -- What paying the bill did, for the screen to say. Null until paid, when loyalty was off, and
  -- again once a paid bill is reversed.
  add column loyalty_outcome     text check (loyalty_outcome in ('visit', 'redeemed', 'already_counted', 'too_short')),
  add constraint sessions_member_attached_by check ((loyalty_member_id is null) = (loyalty_attached_by is null)),
  -- A reward is the member's, and it is the bill's (amount) discount. `is not distinct from`,
  -- because a plain `=` against a null discount_kind would let the row through.
  add constraint sessions_reward_is_member_discount check (
    not loyalty_reward or (loyalty_member_id is not null and discount_kind is not distinct from 'amount')
  );
create index sessions_by_loyalty_member on public.sessions (loyalty_member_id) where loyalty_member_id is not null;

-- ---------------------------------------------------------------------------
-- 2. Comps
-- ---------------------------------------------------------------------------

create table public.comps (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null check (length(btrim(name)) between 1 and 60),
  starts_at           timestamptz not null,
  format              text not null check (format in ('single', 'double')),
  -- Frames a player needs to win a match, and the final.
  race_to             integer not null default 2 check (race_to between 1 and 15),
  final_race_to       integer not null default 3 check (final_race_to between 1 and 15),
  -- Double elimination: a second final is played if the losers' bracket winner takes the first.
  gf_reset            boolean not null default true,
  entry_fee_cents     integer not null check (entry_fee_cents between 0 and 100000),
  -- Shown on the public site.
  listed              boolean not null default true,
  --   scheduled — taking names; no draw yet
  --   running   — drawn
  --   finished / cancelled — over; every table it held has been released
  status              text not null default 'scheduled' check (status in ('scheduled', 'running', 'finished', 'cancelled')),
  -- The draw that stands. 0 = never drawn. A redraw adds 1; older comp_matches rows are ignored.
  draw                integer not null default 0 check (draw >= 0),
  -- How many players the draw that stands had. The bracket's shape is rebuilt from this, the
  -- format and gf_reset, so none of those change once drawn.
  drawn_players       integer check (drawn_players between 3 and 64),
  drawn_at            timestamptz,
  drawn_by            uuid references public.staff (id),
  created_at          timestamptz not null default now(),
  created_by          uuid not null references public.staff (id),
  updated_at          timestamptz not null default now(),
  finished_at         timestamptz,
  finished_by         uuid references public.staff (id),
  cancelled_at        timestamptz,
  cancelled_by        uuid references public.staff (id),
  cancel_approved_by  uuid references public.staff (id),
  cancel_reason       text check (cancel_reason is null or length(btrim(cancel_reason)) between 3 and 500),
  -- Scheduled = not drawn; running or finished = drawn. A comp can be cancelled either way.
  constraint comps_drawn_when_running check (
    (status = 'scheduled' and drawn_players is null)
    or (status in ('running', 'finished') and drawn_players is not null)
    or status = 'cancelled'
  ),
  constraint comps_finished_together check ((status = 'finished') = (finished_at is not null)),
  constraint comps_cancelled_together check (
    (status = 'cancelled') = (cancelled_at is not null)
    and (cancelled_at is null) = (cancelled_by is null)
    and (cancelled_at is null) = (cancel_approved_by is null)
    and (cancelled_at is null) = (cancel_reason is null)
  )
);
create index comps_by_start on public.comps (starts_at desc);

create table public.comp_players (
  id                     uuid primary key default gen_random_uuid(),
  comp_id                uuid not null references public.comps (id),
  -- What goes on the bracket and the public site: a first name, nickname or first name + initial.
  display_name           text not null check (length(btrim(display_name)) between 1 and 30),
  -- 1…n in the draw that stands; null = not in it (never drawn, or withdrawn before the draw).
  seed                   integer check (seed between 1 and 64),
  status                 text not null default 'entered' check (status in ('entered', 'withdrawn')),
  withdrawn_at           timestamptz,
  withdrawn_by           uuid references public.staff (id),
  -- A manager let them in without paying. All four are set together.
  fee_waived_at          timestamptz,
  fee_waived_by          uuid references public.staff (id),
  fee_waive_approved_by  uuid references public.staff (id),
  fee_waive_reason       text check (fee_waive_reason is null or length(btrim(fee_waive_reason)) between 3 and 500),
  added_at               timestamptz not null default now(),
  added_by               uuid not null references public.staff (id),
  updated_at             timestamptz not null default now(),
  constraint comp_players_withdrawn_together check ((status = 'withdrawn') = (withdrawn_at is not null) and (withdrawn_at is null) = (withdrawn_by is null)),
  constraint comp_players_waiver_complete check (
    (fee_waived_at is null and fee_waived_by is null and fee_waive_approved_by is null and fee_waive_reason is null)
    or (fee_waived_at is not null and fee_waived_by is not null and fee_waive_approved_by is not null and fee_waive_reason is not null)
  )
);
-- One of each name in a comp, whatever the capitals, so the bracket is never ambiguous.
create unique index comp_players_name_key on public.comp_players (comp_id, lower(btrim(display_name)));

create table public.comp_matches (
  id           uuid primary key default gen_random_uuid(),
  comp_id      uuid not null references public.comps (id),
  -- The draw this row belongs to. Only rows of comps.draw count.
  draw         integer not null check (draw >= 1),
  -- W = winners' bracket (the whole bracket in single elimination), L = losers' bracket,
  -- GF = grand final (round 1) and its reset (round 2). Rounds and slots count from 1.
  bracket      text not null check (bracket in ('W', 'L', 'GF')),
  round        integer not null check (round between 1 and 12),
  slot         integer not null check (slot between 1 and 32),
  -- Who is in each side. A side is a player, a bye, or not known yet (both empty).
  a_player_id  uuid references public.comp_players (id),
  b_player_id  uuid references public.comp_players (id),
  a_bye        boolean not null default false,
  b_bye        boolean not null default false,
  --   waiting    — a side isn't known yet
  --   ready      — both players known, not started
  --   on_table   — being played on table_id
  --   done       — has a winner (played, or a walkover)
  --   bye        — a side is a bye: settled without play, never shown as a match to play
  --   not_needed — the reset final that didn't have to be played
  status       text not null check (status in ('waiting', 'ready', 'on_table', 'done', 'bye', 'not_needed')),
  winner       text check (winner in ('a', 'b')),
  a_frames     integer check (a_frames between 0 and 30),
  b_frames     integer check (b_frames between 0 and 30),
  -- Won because the opponent withdrew. No frames.
  walkover     boolean not null default false,
  -- The table it is on, and afterwards the table it was played on.
  table_id     uuid references public.tables (id),
  started_at   timestamptz,
  started_by   uuid references public.staff (id),
  finished_at  timestamptz,
  finished_by  uuid references public.staff (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (comp_id, draw, bracket, round, slot),
  constraint comp_matches_side_a check (not (a_bye and a_player_id is not null)),
  constraint comp_matches_side_b check (not (b_bye and b_player_id is not null)),
  constraint comp_matches_playable check (
    status not in ('ready', 'on_table') or (a_player_id is not null and b_player_id is not null)
  ),
  constraint comp_matches_on_table check (status <> 'on_table' or table_id is not null),
  constraint comp_matches_done_has_winner check (status <> 'done' or winner is not null),
  constraint comp_matches_open_has_no_winner check (status not in ('waiting', 'ready', 'on_table', 'not_needed') or winner is null)
);
create index comp_matches_by_comp on public.comp_matches (comp_id, draw);
-- One match on a table at a time.
create unique index comp_matches_one_per_table on public.comp_matches (table_id) where status = 'on_table';

create table public.comp_tables (
  id           uuid primary key default gen_random_uuid(),
  comp_id      uuid not null references public.comps (id),
  table_id     uuid not null references public.tables (id),
  held_at      timestamptz not null default now(),
  held_by      uuid not null references public.staff (id),
  released_at  timestamptz,
  released_by  uuid references public.staff (id),
  constraint comp_tables_release_complete check ((released_at is null) = (released_by is null))
);
-- A table is held by one comp at a time.
create unique index comp_tables_one_open on public.comp_tables (table_id) where released_at is null;
create index comp_tables_by_comp on public.comp_tables (comp_id);

create trigger comps_touch before update on public.comps
  for each row execute function public.touch_updated_at();
create trigger comp_players_touch before update on public.comp_players
  for each row execute function public.touch_updated_at();
create trigger comp_matches_touch before update on public.comp_matches
  for each row execute function public.touch_updated_at();

create trigger comps_no_delete before delete on public.comps
  for each row execute function public.forbid_mutation('a comp is never deleted; cancel it');
create trigger comps_no_truncate before truncate on public.comps
  for each statement execute function public.forbid_mutation('a comp is never deleted');
create trigger comp_players_no_delete before delete on public.comp_players
  for each row execute function public.forbid_mutation('a comp player is never deleted; withdraw them');
create trigger comp_players_no_truncate before truncate on public.comp_players
  for each statement execute function public.forbid_mutation('a comp player is never deleted');
create trigger comp_matches_no_delete before delete on public.comp_matches
  for each row execute function public.forbid_mutation('a comp match is never deleted');
create trigger comp_matches_no_truncate before truncate on public.comp_matches
  for each statement execute function public.forbid_mutation('a comp match is never deleted');
create trigger comp_tables_no_delete before delete on public.comp_tables
  for each row execute function public.forbid_mutation('a table hold is never deleted; release it');
create trigger comp_tables_no_truncate before truncate on public.comp_tables
  for each statement execute function public.forbid_mutation('a table hold is never deleted');

-- The entry-fee line a player's fee was charged on. A fee is paid when a line that hasn't been
-- taken off sits on a paid bill.
alter table public.session_items
  add column comp_player_id uuid references public.comp_players (id);
create index session_items_by_comp_player on public.session_items (comp_player_id) where comp_player_id is not null;

-- A prize paid out of the drawer. Set when the row is written and never changed (timer_app can
-- only update the void columns).
alter table public.cash_movements
  add column comp_id         uuid references public.comps (id),
  add column comp_player_id  uuid references public.comp_players (id),
  add column comp_place      integer check (comp_place between 1 and 64),
  add constraint cash_movements_prize_complete check (
    (comp_id is null and comp_player_id is null and comp_place is null)
    or (comp_id is not null and comp_player_id is not null and comp_place is not null and kind = 'out')
  );
create index cash_movements_by_comp on public.cash_movements (comp_id) where comp_id is not null;

-- ---------------------------------------------------------------------------
-- 3. Broadcasts
-- ---------------------------------------------------------------------------

create function public.broadcast_comps_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    perform realtime.send(jsonb_build_object('entity', tg_table_name, 'at', now()), 'changed', 'comps', false);
  exception when others then
    raise warning 'comps broadcast failed: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.broadcast_comps_change() from anon, authenticated;

create trigger comps_broadcast after insert or update on public.comps
  for each statement execute function public.broadcast_comps_change();
create trigger comp_players_broadcast after insert or update on public.comp_players
  for each statement execute function public.broadcast_comps_change();
create trigger comp_matches_broadcast after insert or update on public.comp_matches
  for each statement execute function public.broadcast_comps_change();
create trigger comp_tables_broadcast after insert or update on public.comp_tables
  for each statement execute function public.broadcast_comps_change();
-- A prize paid, or voided.
create trigger cash_movements_comp_broadcast after insert or update on public.cash_movements
  for each row when (new.comp_id is not null)
  execute function public.broadcast_comps_change();
-- An entry-fee sale paid, reversed or voided changes who has paid. Only counter sales carry
-- entry fees, so a table's bill never pings the comp screens.
create trigger sessions_comp_broadcast after update on public.sessions
  for each row when (new.kind = 'counter' and old.status is distinct from new.status)
  execute function public.broadcast_comps_change();

-- The floor shows a held table as "Comp", and the match on it.
create trigger comp_tables_floor_broadcast after insert or update on public.comp_tables
  for each statement execute function public.broadcast_floor_change();
create trigger comp_matches_floor_broadcast after update on public.comp_matches
  for each row when (old.status is distinct from new.status or old.table_id is distinct from new.table_id)
  execute function public.broadcast_floor_change();

-- ---------------------------------------------------------------------------
-- 4. Grants and RLS
-- ---------------------------------------------------------------------------

revoke all on public.loyalty_members, public.loyalty_events, public.comps, public.comp_players, public.comp_matches,
  public.comp_tables from anon, authenticated;
revoke update, delete, truncate on public.loyalty_events from service_role;
revoke delete, truncate on public.loyalty_members, public.comps, public.comp_players, public.comp_matches, public.comp_tables
  from service_role;

grant select, insert on public.loyalty_events to timer_app;
grant select, insert, update on public.loyalty_members, public.comps, public.comp_players, public.comp_matches,
  public.comp_tables to timer_app;

alter table public.loyalty_members enable row level security;
alter table public.loyalty_events  enable row level security;
alter table public.comps           enable row level security;
alter table public.comp_players    enable row level security;
alter table public.comp_matches    enable row level security;
alter table public.comp_tables     enable row level security;

create policy timer_app_select on public.loyalty_members for select to timer_app using (true);
create policy timer_app_insert on public.loyalty_members for insert to timer_app with check (true);
create policy timer_app_update on public.loyalty_members for update to timer_app using (true) with check (true);

create policy timer_app_select on public.loyalty_events for select to timer_app using (true);
create policy timer_app_insert on public.loyalty_events for insert to timer_app with check (true);

create policy timer_app_select on public.comps for select to timer_app using (true);
create policy timer_app_insert on public.comps for insert to timer_app with check (true);
create policy timer_app_update on public.comps for update to timer_app using (true) with check (true);

create policy timer_app_select on public.comp_players for select to timer_app using (true);
create policy timer_app_insert on public.comp_players for insert to timer_app with check (true);
create policy timer_app_update on public.comp_players for update to timer_app using (true) with check (true);

create policy timer_app_select on public.comp_matches for select to timer_app using (true);
create policy timer_app_insert on public.comp_matches for insert to timer_app with check (true);
create policy timer_app_update on public.comp_matches for update to timer_app using (true) with check (true);

create policy timer_app_select on public.comp_tables for select to timer_app using (true);
create policy timer_app_insert on public.comp_tables for insert to timer_app with check (true);
create policy timer_app_update on public.comp_tables for update to timer_app using (true) with check (true);
