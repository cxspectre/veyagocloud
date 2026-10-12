-- 0072_wallet_pass_attest_keys.sql
--
-- Apple App Attest keys for wallet-pass. Without them anyone can ask the function for a validly
-- signed "Provisum" emergency-card pass with any text; with them (WALLET_REQUIRE_ATTEST on), only
-- the genuine Provisum app on a real Apple device can.
--
-- One row per app install that attested its Secure Enclave key: the key id (SHA-256 of the public
-- key, as the app names it), the public key itself, whether Apple issued it for production or the
-- development sandbox, and the counter of the last assertion accepted (each request must carry a
-- higher one, which is what stops a recorded request from being sent again). Nothing else: no IP,
-- no device name, nothing from a card, and Apple's receipt is not stored. The function verifies the
-- attestation (_shared/app-attest.ts) before calling register_wallet_pass_attest_key.
--
-- A key unused for 400 days is deleted; that install simply attests again the next time.
-- Safe to apply on its own; the function needs it from the deploy that carries App Attest on.

create table if not exists public.wallet_pass_attest_keys (
  key_id text primary key check (key_id ~ '^[A-Za-z0-9+/]{43}=$'),
  public_key text not null check (public_key ~ '^[A-Za-z0-9+/]{87}=$'),
  environment text not null check (environment in ('production', 'development')),
  sign_count bigint not null default 0 check (sign_count >= 0),
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);

create index if not exists wallet_pass_attest_keys_last_used on public.wallet_pass_attest_keys (last_used_at);

alter table public.wallet_pass_attest_keys enable row level security;
-- No policies: nothing but the functions below (service role) touches it.
revoke all on table public.wallet_pass_attest_keys from public, anon, authenticated;

-- Stores a verified key. Sending the same attestation again (a retry) is fine; a different public
-- key under a key id already taken is refused.
create or replace function public.register_wallet_pass_attest_key(
  p_key_id text,
  p_public_key text,
  p_environment text
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  existing text;
begin
  insert into public.wallet_pass_attest_keys (key_id, public_key, environment)
  values (p_key_id, p_public_key, p_environment)
  on conflict (key_id) do nothing;
  if found then
    return true;
  end if;
  select k.public_key into existing from public.wallet_pass_attest_keys k where k.key_id = p_key_id;
  return existing = p_public_key;
end;
$$;

-- The stored key for an assertion: no row when the key is unknown (the app then attests again).
create or replace function public.wallet_pass_attest_key(p_key_id text)
returns table (public_key text, environment text, sign_count bigint)
language sql
stable
security definer
set search_path = public
as $$
  select k.public_key, k.environment, k.sign_count
    from public.wallet_pass_attest_keys k
   where k.key_id = p_key_id;
$$;

-- Compare-and-set: true only when p_counter is above the stored count, so of two requests carrying
-- the same assertion only one gets through.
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
     set sign_count = p_counter, last_used_at = now()
   where key_id = p_key_id and sign_count < p_counter;
  return found;
end;
$$;

revoke all on function public.register_wallet_pass_attest_key(text, text, text) from public, anon, authenticated;
revoke all on function public.wallet_pass_attest_key(text) from public, anon, authenticated;
revoke all on function public.advance_wallet_pass_attest_counter(text, bigint) from public, anon, authenticated;
grant execute on function public.register_wallet_pass_attest_key(text, text, text) to service_role;
grant execute on function public.wallet_pass_attest_key(text) to service_role;
grant execute on function public.advance_wallet_pass_attest_counter(text, bigint) to service_role;

create extension if not exists pg_cron;

do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'wallet-pass-attest-keys-cleanup';
  perform cron.schedule(
    'wallet-pass-attest-keys-cleanup',
    '23 3 * * *',
    $job$ delete from public.wallet_pass_attest_keys where last_used_at < now() - interval '400 days'; $job$
  );
end $$;

comment on table public.wallet_pass_attest_keys is
  'App Attest keys of Provisum installs (key id, public key, environment, last counter). Nothing '
  'personal; unused keys are deleted after 400 days. Service role only, through the functions.';
