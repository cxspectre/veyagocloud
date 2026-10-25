-- 0074_redeem_codes.sql
--
-- Provisum redeem codes, for the redeem-code Edge Function in the Wallet Signing Service project
-- (dtbmnrtuhappvxuldxsf; functions/redeem-code/README.md). A code (PV-XXXX-XXXX-XXXX) turns on Provisum
-- Full for a month, a year or for life. The app sends only the code; the function answers with a token
-- signed with Ed25519 that the app checks offline, so nothing here is needed again once a code is used.
--
-- What is stored, and for how long:
--   • redeem_codes: per code, the HMAC-SHA-256 of its 12 canonical characters under a server-side
--     pepper (the plaintext is never here), the plan and days, how many times it may be and has been
--     redeemed, when it is valid, whether it is turned off, and the owner's batch name and note. Held.
--   • redeem_code_redemptions: one row per redemption, its time, and the caller's hash (an HMAC of the
--     IP or IPv6 /64 under a key derived from the pepper). The hash is cleared after 30 days by the
--     daily job below; the row stays (the code's own count).
--   • redeem_code_attempts, redeem_code_wrong_guesses, redeem_code_blocks: the per-caller hourly limit,
--     unknown codes per caller, and an hour's block after five of them. Caller hashes only; a day.
--   • redeem_code_lookups: a bare timestamp per lookup (and whether App Attest proved it), for the
--     global hourly ceiling. An hour.
-- Nothing else: no code text, no token, no device, nothing from a binder.
--
-- The tables are named redeem_code_* (not "redemptions") because this folder's migrations are also
-- the workspace project's: a `supabase db push` there creates them too, empty and unused, and a
-- generic name would get in the way. RLS is on with no policies everywhere, and nothing is granted to
-- anon or authenticated: only the service role, through the functions, reads or writes them.
--
-- The functions run with search_path = '' (every table is schema-qualified), so nothing a caller can
-- create shadows what they call.

-- ── Codes ────────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.redeem_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash bytea not null unique check (octet_length(code_hash) = 32),
  plan text not null check (plan in ('month', 'year', 'lifetime')),
  days int,
  max_redemptions int not null default 1 check (max_redemptions > 0),
  redeemed_count int not null default 0 check (redeemed_count >= 0),
  valid_from timestamptz,
  expires_at timestamptz,
  disabled boolean not null default false,
  batch text check (batch is null or batch ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  note text check (note is null or length(note) <= 500),
  created_at timestamptz not null default now(),
  -- The app accepts 1 to 3,660 days for a month or a year, and none for lifetime.
  constraint redeem_codes_days check (
    (plan = 'lifetime' and coalesce(days, 0) = 0) or (plan <> 'lifetime' and days between 1 and 3660)),
  constraint redeem_codes_window check (valid_from is null or expires_at is null or valid_from < expires_at)
);

create index if not exists redeem_codes_batch on public.redeem_codes (batch);

create table if not exists public.redeem_code_redemptions (
  id uuid primary key default gen_random_uuid(),
  code_id uuid not null references public.redeem_codes (id) on delete cascade,
  redeemed_at timestamptz not null default now(),
  ip_hash bytea check (ip_hash is null or octet_length(ip_hash) = 32)
);

create index if not exists redeem_code_redemptions_code on public.redeem_code_redemptions (code_id, redeemed_at desc);
create index if not exists redeem_code_redemptions_hashed on public.redeem_code_redemptions (redeemed_at)
  where ip_hash is not null;

-- ── Limits ───────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.redeem_code_attempts (
  ip_hash bytea not null check (octet_length(ip_hash) = 32),
  created_at timestamptz not null default now()
);
create index if not exists redeem_code_attempts_caller on public.redeem_code_attempts (ip_hash, created_at);
create index if not exists redeem_code_attempts_time on public.redeem_code_attempts (created_at);

create table if not exists public.redeem_code_wrong_guesses (
  ip_hash bytea not null check (octet_length(ip_hash) = 32),
  created_at timestamptz not null default now()
);
create index if not exists redeem_code_wrong_guesses_caller on public.redeem_code_wrong_guesses (ip_hash, created_at);
create index if not exists redeem_code_wrong_guesses_time on public.redeem_code_wrong_guesses (created_at);

create table if not exists public.redeem_code_blocks (
  ip_hash bytea primary key check (octet_length(ip_hash) = 32),
  blocked_until timestamptz not null
);

create table if not exists public.redeem_code_lookups (
  created_at timestamptz not null default now(),
  attested boolean not null default false
);
create index if not exists redeem_code_lookups_time on public.redeem_code_lookups (created_at);

alter table public.redeem_codes enable row level security;
alter table public.redeem_code_redemptions enable row level security;
alter table public.redeem_code_attempts enable row level security;
alter table public.redeem_code_wrong_guesses enable row level security;
alter table public.redeem_code_blocks enable row level security;
alter table public.redeem_code_lookups enable row level security;
-- No policies: nothing but the functions below (service role) touches them.
revoke all on table public.redeem_codes, public.redeem_code_redemptions, public.redeem_code_attempts,
  public.redeem_code_wrong_guesses, public.redeem_code_blocks, public.redeem_code_lookups
  from public, anon, authenticated;

-- ── Per caller: every attempt counts, refused ones too; a block refuses everything ───────────────
create or replace function public.note_redeem_attempt(
  p_ip_hash bytea,
  p_max_ip int default 10
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  hits int;
  blocked boolean;
begin
  if p_ip_hash is null or octet_length(p_ip_hash) <> 32 then
    return false;
  end if;

  -- One decision per caller at a time, so two parallel requests cannot both see the last free slot.
  perform pg_advisory_xact_lock(hashtext('redeem_code:' || encode(p_ip_hash, 'hex')));

  delete from public.redeem_code_attempts where created_at < now() - interval '1 day';
  delete from public.redeem_code_blocks where blocked_until <= now();

  select exists (select 1 from public.redeem_code_blocks b where b.ip_hash = p_ip_hash and b.blocked_until > now())
    into blocked;
  select count(*) into hits from public.redeem_code_attempts a
   where a.ip_hash = p_ip_hash and a.created_at >= now() - interval '1 hour';

  -- A caller already at twice its limit stays refused while it keeps trying, without a row per request.
  if hits < 2 * p_max_ip then
    insert into public.redeem_code_attempts (ip_hash) values (p_ip_hash);
  end if;

  return hits < p_max_ip and not blocked;
end;
$$;

-- An unknown code: counts against the caller; the p_max_wrong-th in an hour blocks it for an hour.
-- Returns whether the caller is blocked now.
create or replace function public.note_redeem_wrong_guess(
  p_ip_hash bytea,
  p_max_wrong int default 5
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  wrong int;
begin
  if p_ip_hash is null or octet_length(p_ip_hash) <> 32 then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtext('redeem_code:' || encode(p_ip_hash, 'hex')));

  delete from public.redeem_code_wrong_guesses where created_at < now() - interval '1 day';
  insert into public.redeem_code_wrong_guesses (ip_hash) values (p_ip_hash);
  select count(*) into wrong from public.redeem_code_wrong_guesses w
   where w.ip_hash = p_ip_hash and w.created_at >= now() - interval '1 hour';

  if wrong >= p_max_wrong then
    insert into public.redeem_code_blocks as b (ip_hash, blocked_until)
    values (p_ip_hash, now() + interval '1 hour')
    on conflict (ip_hash) do update
      set blocked_until = greatest(b.blocked_until, excluded.blocked_until);
    return true;
  end if;
  return false;
end;
$$;

-- ── Global: a place under the hourly ceiling for each lookup; unattested ones get a share ────────
create or replace function public.take_redeem_lookup(
  p_attested boolean,
  p_max_global int default 3000,
  p_max_unattested int default 1000
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  global_hits int;
  unattested_hits int;
begin
  perform pg_advisory_xact_lock(hashtext('redeem_code:lookups'));

  delete from public.redeem_code_lookups where created_at < now() - interval '1 hour';

  select count(*), count(*) filter (where not l.attested) into global_hits, unattested_hits
    from public.redeem_code_lookups l
   where l.created_at >= now() - interval '1 hour';

  if global_hits >= p_max_global then
    return false;
  end if;
  if not coalesce(p_attested, false) and unattested_hits >= p_max_unattested then
    return false;
  end if;

  insert into public.redeem_code_lookups (attested) values (coalesce(p_attested, false));
  return true;
end;
$$;

-- ── Redeeming: one transaction, race-safe ────────────────────────────────────────────────────────
-- outcome: 'ok' (token_id, plan and days set; token_id is the code's id, so a code redeemed twice on
-- one Apple Account counts once in the app), 'unknown', 'expired', 'used', or 'disabled' (turned off,
-- or not valid yet). The code's row is locked, and the count only rises while it is below the maximum
-- (UPDATE … WHERE redeemed_count < max_redemptions), so two requests can never both take the last use.
-- An answer lost on the way back: the same caller asking again within 15 minutes for a code it used up
-- gets the same grant, without another use.
create or replace function public.redeem_code_atomic(
  p_code_hash bytea,
  p_ip_hash bytea
) returns table (outcome text, token_id uuid, plan text, days int)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  claimed uuid;
  caller bytea := case when octet_length(p_ip_hash) = 32 then p_ip_hash end;
begin
  if p_code_hash is null or octet_length(p_code_hash) <> 32 then
    return query select 'unknown'::text, null::uuid, null::text, null::int;
    return;
  end if;

  select r.id, r.plan, r.days, r.max_redemptions, r.redeemed_count, r.valid_from, r.expires_at, r.disabled
    into c
    from public.redeem_codes r
   where r.code_hash = p_code_hash
   for update;
  if not found then
    return query select 'unknown'::text, null::uuid, null::text, null::int;
    return;
  end if;

  if c.disabled or (c.valid_from is not null and now() < c.valid_from) then
    return query select 'disabled'::text, null::uuid, null::text, null::int;
    return;
  end if;
  if c.expires_at is not null and now() >= c.expires_at then
    return query select 'expired'::text, null::uuid, null::text, null::int;
    return;
  end if;

  if c.redeemed_count >= c.max_redemptions then
    if caller is not null and exists (
      select 1 from public.redeem_code_redemptions x
       where x.code_id = c.id and x.ip_hash = caller and x.redeemed_at >= now() - interval '15 minutes'
    ) then
      return query select 'ok'::text, c.id, c.plan, coalesce(c.days, 0);
      return;
    end if;
    return query select 'used'::text, null::uuid, null::text, null::int;
    return;
  end if;

  update public.redeem_codes r
     set redeemed_count = r.redeemed_count + 1
   where r.id = c.id and r.redeemed_count < r.max_redemptions
  returning r.id into claimed;
  if claimed is null then
    return query select 'used'::text, null::uuid, null::text, null::int;
    return;
  end if;

  insert into public.redeem_code_redemptions (code_id, ip_hash) values (c.id, caller);
  return query select 'ok'::text, c.id, c.plan, coalesce(c.days, 0);
end;
$$;

revoke all on function public.note_redeem_attempt(bytea, int) from public, anon, authenticated;
revoke all on function public.note_redeem_wrong_guess(bytea, int) from public, anon, authenticated;
revoke all on function public.take_redeem_lookup(boolean, int, int) from public, anon, authenticated;
revoke all on function public.redeem_code_atomic(bytea, bytea) from public, anon, authenticated;
grant execute on function public.note_redeem_attempt(bytea, int) to service_role;
grant execute on function public.note_redeem_wrong_guess(bytea, int) to service_role;
grant execute on function public.take_redeem_lookup(boolean, int, int) to service_role;
grant execute on function public.redeem_code_atomic(bytea, bytea) to service_role;

-- ── Cleanup that holds even when nobody calls ────────────────────────────────────────────────────
create extension if not exists pg_cron;

do $$
begin
  perform cron.unschedule(jobid) from cron.job
   where jobname in ('redeem-code-limits-cleanup', 'redeem-code-lookups-cleanup', 'redeem-code-ip-hash-cleanup');
  perform cron.schedule(
    'redeem-code-limits-cleanup',
    '29 * * * *',
    $job$
      delete from public.redeem_code_attempts where created_at < now() - interval '1 day';
      delete from public.redeem_code_wrong_guesses where created_at < now() - interval '1 day';
      delete from public.redeem_code_blocks where blocked_until <= now();
    $job$
  );
  perform cron.schedule(
    'redeem-code-lookups-cleanup',
    '53 * * * *',
    $job$ delete from public.redeem_code_lookups where created_at < now() - interval '1 hour'; $job$
  );
  perform cron.schedule(
    'redeem-code-ip-hash-cleanup',
    '41 4 * * *',
    $job$ update public.redeem_code_redemptions set ip_hash = null
           where ip_hash is not null and redeemed_at < now() - interval '30 days'; $job$
  );
end $$;

comment on table public.redeem_codes is
  'Provisum redeem codes: HMAC of the code (never the code), plan, days, uses, validity, batch and note. '
  'Service role only, through redeem_code_atomic.';
comment on table public.redeem_code_redemptions is
  'One row per redemption: the code, when, and the caller''s hash, cleared after 30 days.';
comment on function public.note_redeem_attempt(bytea, int) is
  'redeem-code, per caller: logs the attempt (caller hash only, a day; at most twice the limit per '
  'hour) and returns true while the caller is under its hourly limit and not blocked. Service role only.';
comment on function public.note_redeem_wrong_guess(bytea, int) is
  'redeem-code: an unknown code from this caller; the p_max_wrong-th in an hour blocks it for an hour. '
  'Returns whether it is blocked. Service role only.';
comment on function public.take_redeem_lookup(boolean, int, int) is
  'redeem-code, global: one of the hourly places for a lookup (a bare timestamp and whether App Attest '
  'proved it, an hour). Unattested lookups share at most p_max_unattested. Service role only.';
comment on function public.redeem_code_atomic(bytea, bytea) is
  'redeem-code: finds the code by its HMAC and redeems it in one race-safe transaction. Returns '
  '(outcome, token_id, plan, days); outcome ok, unknown, expired, used or disabled. Service role only.';
