-- Music plays from an iPad (AirPlayed to the Sonos), not a TV page. See docs/MUSIC.md.
--
--   * Choosing which iPad plays (tv_state.player_device_id, set from the Music screen) now pings
--     every iPad, so the one that was playing stops at once instead of at its next poll.
--   * The player's own volume starts at 100, so the Sonos volume (Sonos app, the iPad's buttons)
--     works the way staff expect. The Music screen's slider still turns it down from any iPad.
--
-- Additive: the release that is live when this runs either doesn't read tv_state yet or reads it
-- the same way.
--
-- `set local` only lasts for this transaction. Run outside one it does nothing but warn.
set local lock_timeout = '3s';

drop trigger tv_state_broadcast on public.tv_state;

create trigger tv_state_broadcast after update on public.tv_state
  for each row when (
    (old.mode, old.now_item_id, old.now_video_id, old.now_title, old.paused, old.volume, old.skip_seq,
     old.house_playlist_id, old.player_error, old.player_device_id)
    is distinct from
    (new.mode, new.now_item_id, new.now_video_id, new.now_title, new.paused, new.volume, new.skip_seq,
     new.house_playlist_id, new.player_error, new.player_device_id)
  )
  execute function public.broadcast_tv_change();

alter table public.tv_state alter column volume set default 100;
-- Only if nobody has moved the slider from the old default yet.
update public.tv_state set volume = 100 where id = 1 and volume = 60;
