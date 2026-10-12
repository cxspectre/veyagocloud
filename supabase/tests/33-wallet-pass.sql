-- 33-wallet-pass.sql — the Wallet signing service's quota (0070 + 0071 + 0073) and App Attest keys
-- (0072 + 0073).
--
-- What it proves: refused attempts count against their caller but never use up the global ceiling
-- (the denial of service 0071 closes); a caller hammering stays refused without writing a row per
-- request; old rows stop counting and are deleted; 0070's take_wallet_pass_quota still works with
-- the new rule; an attested key is stored once, its counter only rises, and an unknown key has no
-- row; unattested requests take only their share of the ceiling, a key only its passes for the day,
-- and key rows hold days only; none of it is reachable by anon or a signed-in browser.
--
-- Every hash is random and every limit is passed in, relative to what is already in the tables, so
-- the suite reads the same on a busy live project. Everything is rolled back.
begin;

create temp table results(id serial, name text, expected text, actual text, pass boolean);

create function pg_temp.expect(p_name text, p_expected text, p_actual text)
returns void
language sql
as $$
  insert into results(name, expected, actual, pass) values (p_name, p_expected, p_actual, p_expected = p_actual);
$$;

create function pg_temp.new_hash() returns text
language sql
as $$ select encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex') $$;

create function pg_temp.signings() returns int
language sql
as $$ select count(*)::int from public.wallet_pass_signings where created_at >= now() - interval '1 hour' $$;

-- ── 1. Per caller: every attempt counts, refused ones too, and rows stop at twice the limit ──────
do $$
declare
  h text := pg_temp.new_hash();
  answers text := '';
  rows_stored int;
begin
  for i in 1..10 loop
    answers := answers || case when public.note_wallet_pass_attempt(h, 3) then 'y' else 'n' end;
  end loop;
  select count(*) into rows_stored from public.wallet_pass_attempts where ip_hash = h;
  perform pg_temp.expect('PER CALLER: 3 allowed, then refused while it keeps trying', 'yyynnnnnnn', answers);
  perform pg_temp.expect('PER CALLER: a flood writes at most twice the limit', '6', rows_stored::text);
  perform pg_temp.expect('PER CALLER: a malformed hash is refused and not stored', 'false',
                        public.note_wallet_pass_attempt('not a hash', 3)::text);
end $$;

-- ── 2. Refused attempts never reach the global ceiling ────────────────────────────────────────
do $$
declare
  before int := pg_temp.signings();
  h text := pg_temp.new_hash();
begin
  for i in 1..50 loop
    perform public.note_wallet_pass_attempt(h, 1);
  end loop;
  perform pg_temp.expect('CEILING: fifty attempts from one caller take no place under it', before::text,
                        pg_temp.signings()::text);
  perform pg_temp.expect('CEILING: two places left, two signings', 'true true',
                        public.take_wallet_pass_signing(before + 2)::text || ' ' ||
                        public.take_wallet_pass_signing(before + 2)::text);
  perform pg_temp.expect('CEILING: full means no, and a refusal takes no place', 'false ' || (before + 2),
                        public.take_wallet_pass_signing(before + 2)::text || ' ' || pg_temp.signings());
end $$;

-- ── 3. 0070's single call still works, with the new rule ─────────────────────────────────────
do $$
declare
  before int := pg_temp.signings();
  h text := pg_temp.new_hash();
begin
  perform pg_temp.expect('COMPAT: take_wallet_pass_quota allows the first, refuses the caller''s second',
                        'true false',
                        public.take_wallet_pass_quota(h, 1, before + 100)::text || ' ' ||
                        public.take_wallet_pass_quota(h, 1, before + 100)::text);
  perform pg_temp.expect('COMPAT: only the allowed one took a place', (before + 1)::text, pg_temp.signings()::text);
end $$;

-- ── 4. Time: an hour-old attempt no longer counts, a day-old one is deleted ──────────────────
do $$
declare
  h text := pg_temp.new_hash();
  left_over int;
begin
  insert into public.wallet_pass_attempts (ip_hash, created_at)
  select h, now() - interval '2 hours' from generate_series(1, 5);
  insert into public.wallet_pass_attempts (ip_hash, created_at) values (h, now() - interval '25 hours');
  perform pg_temp.expect('TIME: five attempts two hours ago leave the caller allowed', 'true',
                        public.note_wallet_pass_attempt(h, 3)::text);
  select count(*) into left_over from public.wallet_pass_attempts where ip_hash = h and created_at < now() - interval '1 day';
  perform pg_temp.expect('TIME: the day-old attempt is gone after the next call', '0', left_over::text);
  insert into public.wallet_pass_signings (created_at) values (now() - interval '2 hours');
  perform public.take_wallet_pass_signing(1000000);
  select count(*) into left_over from public.wallet_pass_signings where created_at < now() - interval '1 hour';
  perform pg_temp.expect('TIME: signings are held only for the hour the ceiling reads', '0', left_over::text);
end $$;

-- ── 5. App Attest keys ─────────────────────────────────────────────────────────────────────────
do $$
declare
  k text := 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE=';
  p text := 'B' || repeat('a', 86) || '=';
  other text := 'B' || repeat('b', 86) || '=';
  seen text;
begin
  delete from public.wallet_pass_attest_keys where key_id = k;
  perform pg_temp.expect('ATTEST: a new key is stored; the same again is fine; another key under its id is not',
                        'true true false',
                        public.register_wallet_pass_attest_key(k, p, 'production')::text || ' ' ||
                        public.register_wallet_pass_attest_key(k, p, 'production')::text || ' ' ||
                        public.register_wallet_pass_attest_key(k, other, 'production')::text);
  select a.public_key || ' ' || a.environment || ' ' || a.sign_count into seen from public.wallet_pass_attest_key(k) a;
  perform pg_temp.expect('ATTEST: the stored key comes back with count 0', p || ' production 0', seen);
  perform pg_temp.expect('ATTEST: the counter only rises (1, 1 again, 0, 5)', 'true false false true',
                        public.advance_wallet_pass_attest_counter(k, 1)::text || ' ' ||
                        public.advance_wallet_pass_attest_counter(k, 1)::text || ' ' ||
                        public.advance_wallet_pass_attest_counter(k, 0)::text || ' ' ||
                        public.advance_wallet_pass_attest_counter(k, 5)::text);
  perform pg_temp.expect('ATTEST: an unknown key has no row and no counter', '0 false',
                        (select count(*) from public.wallet_pass_attest_key('ZZZZEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE='))::text
                        || ' ' || public.advance_wallet_pass_attest_counter('ZZZZEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE=', 1)::text);
  begin
    perform public.register_wallet_pass_attest_key('not a key id', p, 'production');
    perform pg_temp.expect('ATTEST: a malformed key id is refused', 'refused', 'stored');
  exception when check_violation then
    perform pg_temp.expect('ATTEST: a malformed key id is refused', 'refused', 'refused');
  end;
end $$;

-- ── 6. 0073: unattested requests get a share of the ceiling, attested ones the rest ───────────
do $$
declare
  before int := pg_temp.signings();
  answers text := '';
begin
  -- Room for 3 more in all, of which 1 unattested.
  answers := public.take_wallet_pass_place(false, before + 3, (select count(*)::int from public.wallet_pass_signings
                                                               where not attested and created_at >= now() - interval '1 hour') + 1)::text;
  answers := answers || ' ' || public.take_wallet_pass_place(false, before + 3, (select count(*)::int from public.wallet_pass_signings
                                                               where not attested and created_at >= now() - interval '1 hour'))::text;
  answers := answers || ' ' || public.take_wallet_pass_place(true, before + 3)::text
                     || ' ' || public.take_wallet_pass_place(true, before + 3)::text
                     || ' ' || public.take_wallet_pass_place(true, before + 3)::text;
  perform pg_temp.expect('SHARE: unattested gets its one place, then no; attested fills the rest; full is full',
                        'true false true true false', answers);
  perform pg_temp.expect('SHARE: a refusal takes no place', (before + 3)::text, pg_temp.signings()::text);
end $$;

-- ── 7. 0073: an attested key's passes for the day, its counter, and days only ───────────────
do $$
declare
  k text := 'QbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE=';
  p text := 'B' || repeat('c', 86) || '=';
  row_seen record;
begin
  delete from public.wallet_pass_attest_keys where key_id = k;
  perform public.register_wallet_pass_attest_key(k, p, 'production');
  perform pg_temp.expect('KEY: two passes a day, then the limit; a replay and an unknown key say so',
                        'ok ok limit replay unknown',
                        public.use_wallet_pass_attest_key(k, 1, 2) || ' ' ||
                        public.use_wallet_pass_attest_key(k, 2, 2) || ' ' ||
                        public.use_wallet_pass_attest_key(k, 3, 2) || ' ' ||
                        public.use_wallet_pass_attest_key(k, 2, 5) || ' ' ||
                        public.use_wallet_pass_attest_key('ZZZZEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE=', 9, 5));
  perform pg_temp.expect('KEY: a pass refused for the limit leaves the counter where it was', '2',
                        (select sign_count::text from public.wallet_pass_attest_keys where key_id = k));
  update public.wallet_pass_attest_keys set uses_day = current_date - 1 where key_id = k;
  -- Two statements: one statement's own snapshot wouldn't see the function's update.
  perform pg_temp.expect('KEY: a new day starts a new count', 'ok', public.use_wallet_pass_attest_key(k, 3, 2));
  perform pg_temp.expect('KEY: the new day''s count is one', '1',
                        (select uses_on_day::text from public.wallet_pass_attest_keys where key_id = k));
  select created_at, last_used_at into row_seen from public.wallet_pass_attest_keys where key_id = k;
  perform pg_temp.expect('KEY: made and last used are days, never times of day', 'true true',
                        (row_seen.created_at = date_trunc('day', row_seen.created_at))::text || ' ' ||
                        (row_seen.last_used_at = date_trunc('day', row_seen.last_used_at))::text);
  perform public.advance_wallet_pass_attest_counter(k, 10);
  perform pg_temp.expect('KEY: 0072''s counter call (a function deployed before 0073) writes days only too', 'true',
                        (select (last_used_at = date_trunc('day', last_used_at))::text
                           from public.wallet_pass_attest_keys where key_id = k));
end $$;

-- ── 8. Out of reach of anything but the service role ─────────────────────────────────────────
insert into results(name, expected, actual, pass)
select 'GRANTS: ' || f || ' runs for the service role only', 'service yes · anon no · authenticated no',
       'service ' || case when has_function_privilege('service_role', f, 'execute') then 'yes' else 'no' end ||
       ' · anon ' || case when has_function_privilege('anon', f, 'execute') then 'yes' else 'no' end ||
       ' · authenticated ' || case when has_function_privilege('authenticated', f, 'execute') then 'yes' else 'no' end,
       has_function_privilege('service_role', f, 'execute') and not has_function_privilege('anon', f, 'execute')
       and not has_function_privilege('authenticated', f, 'execute')
from unnest(array['public.note_wallet_pass_attempt(text, int)', 'public.take_wallet_pass_signing(int)',
                  'public.take_wallet_pass_quota(text, int, int)', 'public.register_wallet_pass_attest_key(text, text, text)',
                  'public.wallet_pass_attest_key(text)', 'public.advance_wallet_pass_attest_counter(text, bigint)',
                  'public.take_wallet_pass_place(boolean, int, int)', 'public.use_wallet_pass_attest_key(text, bigint, int)']) as f;

insert into results(name, expected, actual, pass)
select 'TABLES: ' || t || ' has RLS on and nothing for anon or authenticated', 'rls on · no grants',
       'rls ' || case when c.relrowsecurity then 'on' else 'off' end || ' · ' ||
       case when has_table_privilege('anon', t, 'select,insert,update,delete')
              or has_table_privilege('authenticated', t, 'select,insert,update,delete') then 'grants' else 'no grants' end,
       c.relrowsecurity and not has_table_privilege('anon', t, 'select,insert,update,delete')
       and not has_table_privilege('authenticated', t, 'select,insert,update,delete')
from unnest(array['public.wallet_pass_attempts', 'public.wallet_pass_signings', 'public.wallet_pass_attest_keys']) as t
join pg_class c on c.oid = t::regclass;

insert into results(name, expected, actual, pass)
select 'CRON: the three cleanup jobs are scheduled', '3', count(*)::text, count(*) = 3
from cron.job
where jobname in ('wallet-pass-attempts-cleanup', 'wallet-pass-signings-cleanup', 'wallet-pass-attest-keys-cleanup');

select name, expected, actual, case when pass then 'PASS' else 'FAIL' end as result
from results order by id;

rollback;
