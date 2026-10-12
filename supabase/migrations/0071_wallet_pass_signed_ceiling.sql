-- 0071_wallet_pass_signed_ceiling.sql
--
-- wallet-pass's global hourly ceiling counts signed passes, never refusals.
--
-- Under 0070 every attempt went into one table and the global count included refused ones. A single
-- client sending about 2,000 well-formed requests an hour (each refused for its own IP after the
-- 20th) therefore used up the ceiling, and every real person got "rate-limited" for that hour.
--
-- Now there are two counts, asked in this order by the function:
--   • note_wallet_pass_attempt: every attempt still counts against its caller (salted IP hash, or
--     IPv6 /64), refused ones included, so hammering cannot reset its own window. Rows stop being
--     written at twice the caller's limit: past it the caller is refused anyway, and a flood no
--     longer writes a row per request.
--   • take_wallet_pass_signing: only a request about to be signed takes a place under the global
--     ceiling. wallet_pass_signings holds one bare timestamp per such request: no IP hash, nothing
--     from the card, and it is held only for the hour the ceiling looks at.
-- So one caller can take at most its own 20 places an hour. That alone does not stop one client
-- filling the ceiling: a hosting customer can be routed thousands of /64s, and one genuine (or
-- jailbroken) device can sign any body with App Attest. 0073 adds per-/56 and per-/48 limits, a
-- daily limit per App Attest key, and a share of the ceiling that unattested requests can't exceed.
--
-- Safe on top of 0070: it adds a table and two functions, replaces take_wallet_pass_quota under the
-- same signature (a wallet-pass deployed before this migration keeps working, now with the new
-- rule), and adds a cleanup job. Rows written before it count for their caller, not the ceiling.

create table if not exists public.wallet_pass_signings (
  created_at timestamptz not null default now()
);

create index if not exists wallet_pass_signings_time on public.wallet_pass_signings (created_at);

alter table public.wallet_pass_signings enable row level security;
-- No policies: nothing but the functions below (service role) touches it.
revoke all on table public.wallet_pass_signings from public, anon, authenticated;

create or replace function public.note_wallet_pass_attempt(
  p_ip_hash text,
  p_max_ip int default 20
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  ip_hits int;
begin
  if p_ip_hash is null or length(p_ip_hash) <> 64 then
    return false;
  end if;

  -- One caller at a time per hash, so two parallel requests cannot both see the last free slot.
  perform pg_advisory_xact_lock(hashtext('wallet_pass:' || p_ip_hash));

  delete from public.wallet_pass_attempts where created_at < now() - interval '1 day';

  select count(*) into ip_hits from public.wallet_pass_attempts
   where ip_hash = p_ip_hash and created_at >= now() - interval '1 hour';

  -- A caller already at twice its limit stays refused while it keeps trying (each row that ages
  -- out is replaced by its next attempt), without a row per request.
  if ip_hits < 2 * p_max_ip then
    insert into public.wallet_pass_attempts (ip_hash) values (p_ip_hash);
  end if;

  return ip_hits < p_max_ip;
end;
$$;

create or replace function public.take_wallet_pass_signing(
  p_max_global int default 2000
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  global_hits int;
begin
  -- One signing decision at a time, so two requests cannot both take the last place.
  perform pg_advisory_xact_lock(hashtext('wallet_pass:signings'));

  delete from public.wallet_pass_signings where created_at < now() - interval '1 hour';

  select count(*) into global_hits from public.wallet_pass_signings
   where created_at >= now() - interval '1 hour';

  if global_hits >= p_max_global then
    return false;
  end if;

  insert into public.wallet_pass_signings default values;
  return true;
end;
$$;

-- 0070's single call, still here for a wallet-pass deployed before this migration: the caller's attempt
-- first, and only an attempt the caller is allowed takes a place under the ceiling.
create or replace function public.take_wallet_pass_quota(
  p_ip_hash text,
  p_max_ip int default 20,
  p_max_global int default 2000
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.note_wallet_pass_attempt(p_ip_hash, p_max_ip) then
    return false;
  end if;
  return public.take_wallet_pass_signing(p_max_global);
end;
$$;

revoke all on function public.note_wallet_pass_attempt(text, int) from public, anon, authenticated;
revoke all on function public.take_wallet_pass_signing(int) from public, anon, authenticated;
revoke all on function public.take_wallet_pass_quota(text, int, int) from public, anon, authenticated;
grant execute on function public.note_wallet_pass_attempt(text, int) to service_role;
grant execute on function public.take_wallet_pass_signing(int) to service_role;
grant execute on function public.take_wallet_pass_quota(text, int, int) to service_role;

-- The signings clean up when someone signs; this keeps "an hour" true when nobody does.
create extension if not exists pg_cron;

do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'wallet-pass-signings-cleanup';
  perform cron.schedule(
    'wallet-pass-signings-cleanup',
    '47 * * * *',
    $job$ delete from public.wallet_pass_signings where created_at < now() - interval '1 hour'; $job$
  );
end $$;

comment on function public.note_wallet_pass_attempt(text, int) is
  'wallet-pass, per caller: logs the attempt (salted IP hash only, held one day; at most twice the '
  'limit per hour) and returns true while the caller is under its hourly limit. Service role only.';
comment on function public.take_wallet_pass_signing(int) is
  'wallet-pass, global: takes one of the hourly places for a pass about to be signed (a bare '
  'timestamp, held one hour) and returns false once the hour is full. Service role only.';
comment on function public.take_wallet_pass_quota(text, int, int) is
  'Compatibility for wallet-pass before 0071: note_wallet_pass_attempt, then take_wallet_pass_signing. '
  'Service role only.';
