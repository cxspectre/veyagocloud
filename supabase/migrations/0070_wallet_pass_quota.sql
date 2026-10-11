-- 0070_wallet_pass_quota.sql
--
-- The hourly quota for wallet-pass, the Edge Function that signs a Provisum
-- emergency card as an Apple Wallet pass. The function stores nothing from a
-- request; this table holds only a salted hash of the caller's IP and when it
-- called, and keeps it for a day. Same shape as the website enquiry limiter
-- (0020): every attempt is logged, allowed or not, so hammering cannot reset
-- its own window, and a global ceiling bounds what a proxy pool can do.

create table if not exists public.wallet_pass_attempts (
  ip_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists wallet_pass_attempts_ip_time on public.wallet_pass_attempts (ip_hash, created_at);
create index if not exists wallet_pass_attempts_time on public.wallet_pass_attempts (created_at);

alter table public.wallet_pass_attempts enable row level security;
-- No policies: nothing but the function below (service role) touches it.

create or replace function public.take_wallet_pass_quota(
  p_ip_hash text,
  p_max_ip int default 20,
  p_max_global int default 2000
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  cutoff timestamptz := now() - interval '1 hour';
  ip_hits int;
  global_hits int;
begin
  if p_ip_hash is null or length(p_ip_hash) <> 64 then
    return false;
  end if;

  -- One caller at a time per hash, so two parallel requests cannot both see
  -- the last free slot.
  perform pg_advisory_xact_lock(hashtext('wallet_pass:' || p_ip_hash));

  delete from public.wallet_pass_attempts where created_at < now() - interval '1 day';

  select count(*) into ip_hits from public.wallet_pass_attempts
   where ip_hash = p_ip_hash and created_at >= cutoff;
  select count(*) into global_hits from public.wallet_pass_attempts
   where created_at >= cutoff;

  insert into public.wallet_pass_attempts (ip_hash) values (p_ip_hash);

  return ip_hits < p_max_ip and global_hits < p_max_global;
end;
$$;

revoke all on table public.wallet_pass_attempts from public, anon, authenticated;
revoke all on function public.take_wallet_pass_quota(text, int, int) from public;
revoke all on function public.take_wallet_pass_quota(text, int, int) from anon;
revoke all on function public.take_wallet_pass_quota(text, int, int) from authenticated;
grant execute on function public.take_wallet_pass_quota(text, int, int) to service_role;

-- The quota only cleans up when someone calls; this hourly job makes "kept one
-- day" true even when nobody does (the privacy notice promises it).
create extension if not exists pg_cron;

do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'wallet-pass-attempts-cleanup';
  perform cron.schedule(
    'wallet-pass-attempts-cleanup',
    '17 * * * *',
    $job$ delete from public.wallet_pass_attempts where created_at < now() - interval '1 day'; $job$
  );
end $$;

comment on function public.take_wallet_pass_quota(text, int, int) is
  'Hourly quota for the wallet-pass Edge Function: logs the attempt (salted IP hash '
  'only, kept one day) and returns true while the per-IP and global limits allow it. '
  'Service role only.';
