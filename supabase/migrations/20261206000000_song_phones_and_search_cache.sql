-- Song requests counted per phone, and YouTube searches kept between cold starts
-- (lib/server/song-requests.ts, lib/server/phone.ts, lib/server/tv.ts, docs/MUSIC.md).
--
--   * song_requests.phone_hash, public_searches.phone_hash: a keyed hash of the random id a phone
--     carries in a signed cookie. The per-phone limits count on it. Phones on the venue Wi-Fi share
--     one address, so counting on the address gave the whole room one allowance between them.
--     `source_hash` stays what it was, the keyed hash of the address, and now holds a higher
--     ceiling: a phone that throws its cookie away gets a new id but not a new address.
--     Null on rows from before this migration: they count towards the address only.
--   * youtube_search_cache: what YouTube answered for a search, so the same search costs the daily
--     quota once across every server instance instead of once per cold start. Keyed by a hash of
--     the words: the words themselves aren't kept. A cache, not a record: rows are overwritten in
--     place, and an expired row is emptied (the app has no DELETE anywhere).
--
-- Additive only: the release that is live when this runs never reads these columns or this table,
-- and both new columns are nullable, so its inserts still work.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

alter table public.song_requests
  add column phone_hash text check (phone_hash is null or length(phone_hash) = 64);
create index song_requests_by_phone on public.song_requests (phone_hash, created_at desc) where phone_hash is not null;

alter table public.public_searches
  add column phone_hash text check (phone_hash is null or length(phone_hash) = 64);
create index public_searches_by_phone on public.public_searches (phone_hash, at desc) where phone_hash is not null;

create table public.youtube_search_cache (
  -- sha256 (hex) of the search: lower case, one space between words.
  key         text primary key check (key ~ '^[0-9a-f]{64}$'),
  -- The tracks as the app sends them to a screen (TvTrackDTO[]). '[]' once the row has expired.
  results     jsonb not null check (jsonb_typeof(results) = 'array'),
  fetched_at  timestamptz not null default now()
);
create index youtube_search_cache_by_age on public.youtube_search_cache (fetched_at);

-- Deliberately no broadcast trigger: nothing on a screen changes when a search is remembered.

revoke all on public.youtube_search_cache from anon, authenticated;

grant select, insert, update on public.youtube_search_cache to timer_app;

alter table public.youtube_search_cache enable row level security;

create policy timer_app_select on public.youtube_search_cache for select to timer_app using (true);
create policy timer_app_insert on public.youtube_search_cache for insert to timer_app with check (true);
create policy timer_app_update on public.youtube_search_cache for update to timer_app using (true) with check (true);
