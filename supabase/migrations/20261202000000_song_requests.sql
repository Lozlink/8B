-- QR codes customers scan in the venue, and the song requests they send (lib/server/song-requests.ts,
-- lib/server/table-page.ts, docs/MUSIC.md).
--
--   * tables.public_token: what a table's printed QR code points at (https://8balllounge.com.au/t/…).
--     Random, so tables can't be found by guessing. A manager can replace it; the old print then
--     stops working.
--   * song_requests: one row per request. Staff approve (it joins tv_queue) or decline. What was
--     asked for is never changed and never deleted. Pending ones left over 3 hours are treated as
--     lapsed when read; nothing rewrites them.
--   * public_searches: one row per YouTube search a customer's phone caused (cache hits aren't
--     searches), so customers get a daily share of the quota and staff keep the rest.
--   * tv_state.requests_open: staff can stop taking requests.
--
-- Additive only: the release that is live when this runs never reads these columns or tables, and
-- the new column on tables has a default, so its inserts still work.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

-- 12 hex characters (48 random bits) from a v4 UUID. New tokens made by the app are longer.
alter table public.tables
  add column public_token text not null default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
  check (public_token ~ '^[A-Za-z0-9_-]{10,32}$');
create unique index tables_public_token_key on public.tables (public_token);

create table public.song_requests (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  video_id       text not null check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  title          text not null check (length(title) between 1 and 300),
  channel        text check (channel is null or length(channel) between 1 and 200),
  duration_s     integer check (duration_s is null or duration_s between 0 and 86400),
  -- The table whose code it was sent from; null for the general code.
  table_id       uuid references public.tables (id),
  -- Keyed hash of the sender's address (HMAC with the server's secret), to slow down repeat senders.
  source_hash    text not null check (length(source_hash) = 64),
  status         text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  decided_at     timestamptz,
  decided_by     uuid references public.staff (id),
  -- Approved: the queue entry it became (or the one already queued for the same video).
  queue_item_id  uuid references public.tv_queue (id),
  constraint song_requests_decided_together check ((status = 'pending') = (decided_at is null)),
  constraint song_requests_approved_has_item check ((status = 'approved') = (queue_item_id is not null))
);
create index song_requests_pending on public.song_requests (created_at) where status = 'pending';
create index song_requests_by_source on public.song_requests (source_hash, created_at desc);

create table public.public_searches (
  id           uuid primary key default gen_random_uuid(),
  at           timestamptz not null default now(),
  source_hash  text not null check (length(source_hash) = 64)
);
create index public_searches_recent on public.public_searches (at desc);
create index public_searches_by_source on public.public_searches (source_hash, at desc);

alter table public.tv_state add column requests_open boolean not null default true;

-- A new or decided request pings every Music screen, like a queue change.
create trigger song_requests_broadcast after insert or update on public.song_requests
  for each statement execute function public.broadcast_tv_change();

drop trigger tv_state_broadcast on public.tv_state;
create trigger tv_state_broadcast after update on public.tv_state
  for each row when (
    (old.mode, old.now_item_id, old.now_video_id, old.now_title, old.paused, old.volume, old.skip_seq,
     old.house_playlist_id, old.player_error, old.player_device_id, old.requests_open)
    is distinct from
    (new.mode, new.now_item_id, new.now_video_id, new.now_title, new.paused, new.volume, new.skip_seq,
     new.house_playlist_id, new.player_error, new.player_device_id, new.requests_open)
  )
  execute function public.broadcast_tv_change();

revoke all on public.song_requests, public.public_searches from anon, authenticated;
revoke delete, truncate on public.song_requests, public.public_searches from service_role;

grant select, insert on public.song_requests, public.public_searches to timer_app;
-- Only the decision can change. What was asked for stays as it was sent.
grant update (status, decided_at, decided_by, queue_item_id) on public.song_requests to timer_app;

alter table public.song_requests enable row level security;
alter table public.public_searches enable row level security;

create policy timer_app_select on public.song_requests for select to timer_app using (true);
create policy timer_app_insert on public.song_requests for insert to timer_app with check (true);
create policy timer_app_update on public.song_requests for update to timer_app using (true) with check (true);

create policy timer_app_select on public.public_searches for select to timer_app using (true);
create policy timer_app_insert on public.public_searches for insert to timer_app with check (true);
