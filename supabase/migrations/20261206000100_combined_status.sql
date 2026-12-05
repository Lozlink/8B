-- A new bill status, 'combined': the bill has been put on another bill and is paid there
-- (lib/server/sessions.ts combineBills). The columns and rules that go with it are in the next
-- migration.
--
-- On its own because Postgres won't let a new enum value be used in the transaction that adds it,
-- and the next migration's constraints use it.
--
-- Additive: the release that is live when this runs never writes the new value.
alter type public.session_status add value if not exists 'combined';
