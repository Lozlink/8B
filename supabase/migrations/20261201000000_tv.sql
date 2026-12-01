-- YouTube on the venue's TV, run from the staff Music screen (lib/server/tv.ts, docs/TV.md).
--
--   * tv_queue: one row per track staff added. A row is never deleted: taking a track off the queue
--     marks it 'removed', and finished tracks stay as the "Recently played" list.
--   * tv_state: one row (id = 1). What the TV is on, the controls staff set (pause, volume, skip,
--     house playlist), and when the TV last checked in.
--
-- Broadcasts: a data-less "changed" ping on the "tv" topic when the queue or anything staff see
-- changes. The TV's heartbeat (playhead, last seen) does not ping, or every open Music screen would
-- refetch every 15 seconds.
--
-- Additive only: the release that is live when this runs never reads these tables.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

create table public.tv_queue (
  id          uuid primary key default gen_random_uuid(),
  video_id    text not null check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  title       text not null check (length(title) between 1 and 300),
  channel     text check (channel is null or length(channel) between 1 and 200),
  duration_s  integer check (duration_s is null or duration_s between 0 and 86400),
  -- Play order among queued rows. "Play next" goes below the smallest, so it can be negative.
  position    bigint not null,
  status      text not null default 'queued'
              check (status in ('queued', 'playing', 'played', 'skipped', 'failed', 'removed')),
  added_by    uuid references public.staff (id),
  added_at    timestamptz not null default now(),
  started_at  timestamptz,
  ended_at    timestamptz,
  error       text check (error is null or length(error) between 1 and 300),
  constraint tv_queue_ended_when_done check ((status in ('queued', 'playing')) = (ended_at is null))
);
create index tv_queue_up_next on public.tv_queue (position, added_at) where status = 'queued';
create index tv_queue_recent on public.tv_queue (ended_at desc) where status in ('played', 'skipped', 'failed');
-- One track plays at a time.
create unique index tv_queue_one_playing on public.tv_queue ((true)) where status = 'playing';

create table public.tv_state (
  id                smallint primary key default 1 check (id = 1),
  mode              text not null default 'idle' check (mode in ('idle', 'queue', 'house')),
  now_item_id       uuid references public.tv_queue (id),
  now_video_id      text check (now_video_id is null or now_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  now_title         text check (now_title is null or length(now_title) between 1 and 300),
  now_channel       text check (now_channel is null or length(now_channel) between 1 and 200),
  now_duration_s    integer check (now_duration_s is null or now_duration_s between 0 and 86400),
  -- The playhead the TV last reported, and when.
  now_position_s    integer check (now_position_s is null or now_position_s between 0 and 86400),
  now_position_at   timestamptz,
  paused            boolean not null default false,
  volume            smallint not null default 60 check (volume between 0 and 100),
  -- Staff Skip / Play now bump this; the TV skips once per increase it sees.
  skip_seq          integer not null default 0 check (skip_seq >= 0),
  house_playlist_id text check (house_playlist_id is null or house_playlist_id ~ '^[A-Za-z0-9_-]{12,64}$'),
  house_title       text check (house_title is null or length(house_title) between 1 and 300),
  -- Playlist position of the house track the TV last said it was on.
  house_index       integer not null default 0 check (house_index between 0 and 100000),
  player_seen_at    timestamptz,
  player_device_id  uuid references public.devices (id),
  player_error      text check (player_error is null or length(player_error) between 1 and 300),
  updated_at        timestamptz not null default now(),
  constraint tv_state_item_iff_queue check ((mode = 'queue') = (now_item_id is not null)),
  constraint tv_state_house_needs_playlist check (mode <> 'house' or house_playlist_id is not null)
);
insert into public.tv_state (id) values (1);

create trigger tv_state_touch before update on public.tv_state
  for each row execute function public.touch_updated_at();

create function public.broadcast_tv_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    perform realtime.send(jsonb_build_object('entity', tg_table_name, 'at', now()), 'changed', 'tv', false);
  exception when others then
    raise warning 'tv broadcast failed: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.broadcast_tv_change() from anon, authenticated;

create trigger tv_queue_broadcast after insert or update on public.tv_queue
  for each statement execute function public.broadcast_tv_change();

-- Row-level so it can compare: only what staff see. Not the playhead or the last-seen time.
create trigger tv_state_broadcast after update on public.tv_state
  for each row when (
    (old.mode, old.now_item_id, old.now_video_id, old.now_title, old.paused, old.volume, old.skip_seq,
     old.house_playlist_id, old.player_error)
    is distinct from
    (new.mode, new.now_item_id, new.now_video_id, new.now_title, new.paused, new.volume, new.skip_seq,
     new.house_playlist_id, new.player_error)
  )
  execute function public.broadcast_tv_change();

revoke all on public.tv_queue, public.tv_state from anon, authenticated;
revoke delete, truncate on public.tv_queue, public.tv_state from service_role;

grant select, insert, update on public.tv_queue to timer_app;
grant select, update on public.tv_state to timer_app;

alter table public.tv_queue enable row level security;
alter table public.tv_state enable row level security;

create policy timer_app_select on public.tv_queue for select to timer_app using (true);
create policy timer_app_insert on public.tv_queue for insert to timer_app with check (true);
create policy timer_app_update on public.tv_queue for update to timer_app using (true) with check (true);

create policy timer_app_select on public.tv_state for select to timer_app using (true);
create policy timer_app_update on public.tv_state for update to timer_app using (true) with check (true);
