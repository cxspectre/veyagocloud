-- 0073_wallet_pass_quota_blocks.sql
--
-- wallet-pass: one client can no longer fill the global ceiling, and an App Attest key row says
-- only which day it was used.
--
-- 0071 counted each caller (an IPv4 address or an IPv6 /64) and let 2,000 signed passes an hour
-- through. A hosting customer is often routed a /56 or a /48 (256 or 65,536 /64s, 20 passes an
-- hour each), and one genuine or jailbroken device can sign any body with App Attest, so one client
-- could still fill the hour for everyone. Now:
--   • the function also counts the /56 and the /48 a /64 sits in, each with its own hourly limit
--     (note_wallet_pass_attempt is called once per level; no SQL change was needed for that);
--   • take_wallet_pass_place: a request without valid App Attest proof may take only a share of
--     the ceiling (500 of 2,000 by default), so unattested traffic never starves the app, whether
--     WALLET_REQUIRE_ATTEST is on or off;
--   • use_wallet_pass_attest_key: the counter compare-and-set of 0072, plus at most 30 passes a day
--     per attested key.
--
-- Linking a key to an IP: each attested request writes an attempt row (salted IP hash, exact time)
-- and then updates the key row. 0072 set last_used_at = now(), so the two lined up to the
-- millisecond. Key rows now hold days only (created_at, last_used_at and the day's count), so no
-- timestamp ties a key to an attempt. Row versions in Postgres still follow the order writes
-- happened, so someone with database access could line up a key's last update with an attempt
-- for the day the attempt rows are held; after that day nothing ties them together.
--
-- Safe on top of 0072: it adds columns, a table column with a default, and new functions, and keeps
-- take_wallet_pass_signing and advance_wallet_pass_attest_counter for a function deployed before it
-- (the latter now also writes days only).

-- ── Unattested requests get a share of the ceiling ──────────────────────────────────────────────
alter table public.wallet_pass_signings
  add column if not exists attested boolean not null default false;

create or replace function public.take_wallet_pass_place(
  p_attested boolean,
  p_max_global int default 2000,
  p_max_unattested int default 500
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  global_hits int;
  unattested_hits int;
begin
  -- One signing decision at a time (the same lock as take_wallet_pass_signing), so two requests
  -- cannot both take the last place.
  perform pg_advisory_xact_lock(hashtext('wallet_pass:signings'));

  delete from public.wallet_pass_signings where created_at < now() - interval '1 hour';

  select count(*), count(*) filter (where not attested) into global_hits, unattested_hits
    from public.wallet_pass_signings
   where created_at >= now() - interval '1 hour';

  if global_hits >= p_max_global then
    return false;
  end if;
  if not coalesce(p_attested, false) and unattested_hits >= p_max_unattested then
    return false;
  end if;

  insert into public.wallet_pass_signings (attested) values (coalesce(p_attested, false));
  return true;
end;
$$;

-- ── App Attest keys: a daily share each, and days only ──────────────────────────────────────────
alter table public.wallet_pass_attest_keys
  add column if not exists uses_day date,
  add column if not exists uses_on_day int not null default 0 check (uses_on_day >= 0);

alter table public.wallet_pass_attest_keys
  alter column created_at set default date_trunc('day', now()),
  alter column last_used_at set default date_trunc('day', now());

update public.wallet_pass_attest_keys
   set created_at = date_trunc('day', created_at),
       last_used_at = date_trunc('day', last_used_at)
 where created_at <> date_trunc('day', created_at)
    or last_used_at <> date_trunc('day', last_used_at);

-- 'ok' (the counter rose and the key had passes left today), 'replay' (the counter didn't rise),
-- 'limit' (the key's passes for today are used; its counter is left as it was) or 'unknown'.
create or replace function public.use_wallet_pass_attest_key(
  p_key_id text,
  p_counter bigint,
  p_max_daily int default 30
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  k record;
begin
  select sign_count, uses_day, uses_on_day into k
    from public.wallet_pass_attest_keys
   where key_id = p_key_id
   for update;
  if not found then
    return 'unknown';
  end if;
  if k.sign_count >= p_counter then
    return 'replay';
  end if;
  if k.uses_day = current_date and k.uses_on_day >= p_max_daily then
    return 'limit';
  end if;
  update public.wallet_pass_attest_keys
     set sign_count = p_counter,
         last_used_at = date_trunc('day', now()),
         uses_on_day = case when uses_day = current_date then uses_on_day + 1 else 1 end,
         uses_day = current_date
   where key_id = p_key_id;
  return 'ok';
end;
$$;

-- 0072's compare-and-set, for a function deployed before this migration: days only from now on.
create or replace function public.advance_wallet_pass_attest_counter(
  p_key_id text,
  p_counter bigint
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.wallet_pass_attest_keys
     set sign_count = p_counter, last_used_at = date_trunc('day', now())
   where key_id = p_key_id and sign_count < p_counter;
  return found;
end;
$$;

revoke all on function public.take_wallet_pass_place(boolean, int, int) from public, anon, authenticated;
revoke all on function public.use_wallet_pass_attest_key(text, bigint, int) from public, anon, authenticated;
grant execute on function public.take_wallet_pass_place(boolean, int, int) to service_role;
grant execute on function public.use_wallet_pass_attest_key(text, bigint, int) to service_role;

comment on function public.take_wallet_pass_place(boolean, int, int) is
  'wallet-pass, global: takes one of the hourly places for a pass about to be signed (a bare '
  'timestamp and whether App Attest proved the request, held one hour). Unattested requests share '
  'at most p_max_unattested of them. Service role only.';
comment on function public.use_wallet_pass_attest_key(text, bigint, int) is
  'wallet-pass, App Attest: raises the key''s counter (refusing a replay) and counts the key''s '
  'passes for the day (at most p_max_daily). Writes days only. Service role only.';
comment on table public.wallet_pass_attest_keys is
  'App Attest keys of Provisum installs (key id, public key, environment, last counter, and the '
  'days it was made and last used, with that day''s count). Nothing from a card and no IP; only '
  'days, so no timestamp ties a key to an attempt. Unused keys are deleted after 400 days. Service '
  'role only, through the functions.';
