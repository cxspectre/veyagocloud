-- 34-redeem-codes.sql — Provisum redeem codes (0074): redeem_code_atomic, the per-caller limits, the
-- wrong-guess block, the global ceiling, and who can reach any of it.
--
-- What it proves: a single-use code redeems once and then says "used", while the same caller asking
-- again within 15 minutes (an answer lost on the way back) gets the same grant without another use; a
-- code for three redeems three times; an expired, a turned-off and a not-yet-valid code never redeem
-- and never count; an unknown or malformed hash is "unknown"; lifetime carries 0 days; the plan's days
-- are checked; every attempt counts against its caller, a flood writes at most twice the limit, five
-- unknown codes in an hour block the caller for an hour (and the block ends); unattested lookups get
-- only their share of the global ceiling; the functions run for the service role only; the tables have
-- RLS on with nothing for anon or authenticated, and reading them directly as either is refused; the
-- cleanup jobs are scheduled.
--
-- Every hash is random and every limit is passed in, so the suite reads the same on a live project.
-- Everything is rolled back. Run it in the SQL editor of dtbmnrtuhappvxuldxsf after 0074: every row must
-- say PASS.
begin;

create temp table results(id serial, name text, expected text, actual text, pass boolean);

create function pg_temp.expect(p_name text, p_expected text, p_actual text)
returns void
language sql
as $$
  insert into results(name, expected, actual, pass) values (p_name, p_expected, p_actual, p_expected = p_actual);
$$;

create function pg_temp.new_hash() returns bytea
language sql
as $$ select sha256(convert_to(gen_random_uuid()::text, 'UTF8')) $$;

create function pg_temp.redeem(p_code bytea, p_caller bytea) returns text
language sql
as $$ select r.outcome || coalesce(':' || r.plan || ':' || r.days, '') from public.redeem_code_atomic(p_code, p_caller) r $$;

create function pg_temp.lookups() returns int
language sql
as $$ select count(*)::int from public.redeem_code_lookups where created_at >= now() - interval '1 hour' $$;

-- ── 1. Single use, and the same caller's retry ───────────────────────────────────────────────────
do $$
declare
  code bytea := pg_temp.new_hash();
  first_caller bytea := pg_temp.new_hash();
  the_code uuid;
  got uuid;
begin
  insert into public.redeem_codes (code_hash, plan, days, max_redemptions) values (code, 'year', 365, 1)
  returning id into the_code;
  select r.token_id into got from public.redeem_code_atomic(code, first_caller) r;
  perform pg_temp.expect('SINGLE: the first redeem is ok, and the token id is the code''s id', 'true', (got = the_code)::text);
  perform pg_temp.expect('SINGLE: someone else after it gets used', 'used', pg_temp.redeem(code, pg_temp.new_hash()));
  perform pg_temp.expect('SINGLE: no caller at all after it gets used', 'used', pg_temp.redeem(code, null));
  perform pg_temp.expect('RETRY: the same caller within 15 minutes gets the same grant', 'ok:year:365',
                        pg_temp.redeem(code, first_caller));
  perform pg_temp.expect('RETRY: without another use or another row', '1 1',
                        (select redeemed_count::text from public.redeem_codes where id = the_code) || ' ' ||
                        (select count(*)::text from public.redeem_code_redemptions x where x.code_id = the_code));
  update public.redeem_code_redemptions x set redeemed_at = now() - interval '16 minutes' where x.code_id = the_code;
  perform pg_temp.expect('RETRY: after 15 minutes it is used', 'used', pg_temp.redeem(code, first_caller));
end $$;

-- ── 2. A code for three ─────────────────────────────────────────────────────────────────────────
do $$
declare
  code bytea := pg_temp.new_hash();
  answers text := '';
begin
  insert into public.redeem_codes (code_hash, plan, days, max_redemptions) values (code, 'month', 30, 3);
  for i in 1..4 loop
    answers := answers || pg_temp.redeem(code, pg_temp.new_hash()) || ' ';
  end loop;
  perform pg_temp.expect('THREE: three redeem, the fourth is used', 'ok:month:30 ok:month:30 ok:month:30 used ', answers);
  perform pg_temp.expect('THREE: the count stops at the maximum', '3',
                        (select redeemed_count::text from public.redeem_codes where code_hash = code));
end $$;

-- ── 3. Expired, turned off, not valid yet, unknown, malformed ────────────────────────────────────
do $$
declare
  code_expired bytea := pg_temp.new_hash();
  code_off bytea := pg_temp.new_hash();
  code_early bytea := pg_temp.new_hash();
begin
  insert into public.redeem_codes (code_hash, plan, days, expires_at) values (code_expired, 'month', 30, now() - interval '1 minute');
  insert into public.redeem_codes (code_hash, plan, days, disabled) values (code_off, 'month', 30, true);
  insert into public.redeem_codes (code_hash, plan, days, valid_from) values (code_early, 'month', 30, now() + interval '1 day');
  perform pg_temp.expect('EXPIRED: an expired code is expired', 'expired', pg_temp.redeem(code_expired, pg_temp.new_hash()));
  perform pg_temp.expect('DISABLED: a turned-off code is disabled', 'disabled', pg_temp.redeem(code_off, pg_temp.new_hash()));
  perform pg_temp.expect('VALID FROM: a code before its first day reads as disabled', 'disabled',
                        pg_temp.redeem(code_early, pg_temp.new_hash()));
  perform pg_temp.expect('NONE OF THEM: nothing was used or recorded', '0 0',
                        (select sum(redeemed_count)::text from public.redeem_codes where code_hash in (code_expired, code_off, code_early))
                        || ' ' || (select count(*)::text from public.redeem_code_redemptions x
                                    join public.redeem_codes c on c.id = x.code_id
                                   where c.code_hash in (code_expired, code_off, code_early)));
  perform pg_temp.expect('UNKNOWN: a hash no code has is unknown', 'unknown', pg_temp.redeem(pg_temp.new_hash(), pg_temp.new_hash()));
  perform pg_temp.expect('UNKNOWN: a malformed hash is unknown', 'unknown', pg_temp.redeem('\x00'::bytea, pg_temp.new_hash()));
  perform pg_temp.expect('UNKNOWN: no hash is unknown', 'unknown', pg_temp.redeem(null, pg_temp.new_hash()));
end $$;

-- ── 4. Lifetime, and the days a plan may carry ───────────────────────────────────────────────────
do $$
declare
  forever bytea := pg_temp.new_hash();
  refusals text := '';
begin
  insert into public.redeem_codes (code_hash, plan) values (forever, 'lifetime');
  perform pg_temp.expect('LIFETIME: redeems with 0 days', 'ok:lifetime:0', pg_temp.redeem(forever, pg_temp.new_hash()));
  begin
    insert into public.redeem_codes (code_hash, plan, days) values (pg_temp.new_hash(), 'month', 0);
    refusals := refusals || 'stored ';
  exception when check_violation then refusals := refusals || 'refused ';
  end;
  begin
    insert into public.redeem_codes (code_hash, plan, days) values (pg_temp.new_hash(), 'lifetime', 30);
    refusals := refusals || 'stored ';
  exception when check_violation then refusals := refusals || 'refused ';
  end;
  begin
    insert into public.redeem_codes (code_hash, plan, days) values (pg_temp.new_hash(), 'week', 7);
    refusals := refusals || 'stored ';
  exception when check_violation then refusals := refusals || 'refused ';
  end;
  begin
    insert into public.redeem_codes (code_hash, plan, days) values ('\x0102'::bytea, 'month', 30);
    refusals := refusals || 'stored';
  exception when check_violation then refusals := refusals || 'refused';
  end;
  perform pg_temp.expect('DAYS: a month of 0 days, a lifetime of 30, an unknown plan and a short hash are refused',
                        'refused refused refused refused', refusals);
end $$;

-- ── 5. Per caller: every attempt counts, a flood writes at most twice the limit ──────────────────
do $$
declare
  h bytea := pg_temp.new_hash();
  answers text := '';
begin
  for i in 1..10 loop
    answers := answers || case when public.note_redeem_attempt(h, 3) then 'y' else 'n' end;
  end loop;
  perform pg_temp.expect('PER CALLER: 3 allowed, then refused while it keeps trying', 'yyynnnnnnn', answers);
  perform pg_temp.expect('PER CALLER: a flood writes at most twice the limit', '6',
                        (select count(*)::text from public.redeem_code_attempts where ip_hash = h));
  perform pg_temp.expect('PER CALLER: a malformed hash is refused', 'false', public.note_redeem_attempt('\x00'::bytea, 3)::text);
  insert into public.redeem_code_attempts (ip_hash, created_at) values (h, now() - interval '25 hours');
  perform public.note_redeem_attempt(pg_temp.new_hash(), 3);
  perform pg_temp.expect('TIME: day-old attempts are deleted by the next call', '0',
                        (select count(*)::text from public.redeem_code_attempts
                          where ip_hash = h and created_at < now() - interval '1 day'));
end $$;

-- ── 6. Wrong guesses: the fifth in an hour blocks for an hour ────────────────────────────────────
do $$
declare
  h bytea := pg_temp.new_hash();
  answers text := '';
begin
  for i in 1..5 loop
    answers := answers || case when public.note_redeem_wrong_guess(h, 5) then 'b' else '.' end;
  end loop;
  perform pg_temp.expect('WRONG: four wrong guesses leave it open, the fifth blocks it', '....b', answers);
  perform pg_temp.expect('WRONG: a blocked caller is refused though under its hourly limit', 'false',
                        public.note_redeem_attempt(h, 100)::text);
  perform pg_temp.expect('WRONG: the block lasts about an hour', 'true',
                        (select (blocked_until between now() + interval '59 minutes' and now() + interval '61 minutes')::text
                           from public.redeem_code_blocks where ip_hash = h));
  update public.redeem_code_blocks set blocked_until = now() - interval '1 second' where ip_hash = h;
  perform pg_temp.expect('WRONG: once the block has ended, the caller is let through again', 'true',
                        public.note_redeem_attempt(h, 100)::text);
  perform pg_temp.expect('WRONG: and the ended block is gone', '0',
                        (select count(*)::text from public.redeem_code_blocks where ip_hash = h));
end $$;

-- ── 7. Global: unattested lookups get a share, attested ones the rest ────────────────────────────
do $$
declare
  before int := pg_temp.lookups();
  unattested int := (select count(*)::int from public.redeem_code_lookups
                      where not attested and created_at >= now() - interval '1 hour');
  answers text;
begin
  answers := public.take_redeem_lookup(false, before + 3, unattested + 1)::text || ' ' ||
             public.take_redeem_lookup(false, before + 3, unattested + 1)::text || ' ' ||
             public.take_redeem_lookup(true, before + 3)::text || ' ' ||
             public.take_redeem_lookup(true, before + 3)::text || ' ' ||
             public.take_redeem_lookup(true, before + 3)::text;
  perform pg_temp.expect('CEILING: unattested gets its one place, then no; attested fills the rest; full is full',
                        'true false true true false', answers);
  perform pg_temp.expect('CEILING: a refusal takes no place', (before + 3)::text, pg_temp.lookups()::text);
end $$;

-- ── 8. Out of reach of anything but the service role ─────────────────────────────────────────────
insert into results(name, expected, actual, pass)
select 'GRANTS: ' || f || ' runs for the service role only', 'service yes · anon no · authenticated no',
       'service ' || case when has_function_privilege('service_role', f, 'execute') then 'yes' else 'no' end ||
       ' · anon ' || case when has_function_privilege('anon', f, 'execute') then 'yes' else 'no' end ||
       ' · authenticated ' || case when has_function_privilege('authenticated', f, 'execute') then 'yes' else 'no' end,
       has_function_privilege('service_role', f, 'execute') and not has_function_privilege('anon', f, 'execute')
       and not has_function_privilege('authenticated', f, 'execute')
from unnest(array['public.note_redeem_attempt(bytea, int)', 'public.note_redeem_wrong_guess(bytea, int)',
                  'public.take_redeem_lookup(boolean, int, int)', 'public.redeem_code_atomic(bytea, bytea)']) as f;

insert into results(name, expected, actual, pass)
select 'TABLES: ' || t || ' has RLS on and nothing for anon or authenticated', 'rls on · no grants',
       'rls ' || case when c.relrowsecurity then 'on' else 'off' end || ' · ' ||
       case when has_table_privilege('anon', t, 'select,insert,update,delete')
              or has_table_privilege('authenticated', t, 'select,insert,update,delete') then 'grants' else 'no grants' end,
       c.relrowsecurity and not has_table_privilege('anon', t, 'select,insert,update,delete')
       and not has_table_privilege('authenticated', t, 'select,insert,update,delete')
from unnest(array['public.redeem_codes', 'public.redeem_code_redemptions', 'public.redeem_code_attempts',
                  'public.redeem_code_wrong_guesses', 'public.redeem_code_blocks', 'public.redeem_code_lookups']) as t
join pg_class c on c.oid = t::regclass;

-- Reading the codes directly, and calling the redeem function, as a browser would: refused.
do $$
declare
  who text;
  read_codes text;
  called text;
begin
  foreach who in array array['anon', 'authenticated'] loop
    begin
      execute format('set local role %I', who);
      perform 1 from public.redeem_codes limit 1;
      read_codes := 'read';
      reset role;
    exception when insufficient_privilege then
      read_codes := 'denied';
    end;
    begin
      execute format('set local role %I', who);
      perform 1 from public.redeem_code_atomic(sha256('x'::bytea), null);
      called := 'called';
      reset role;
    exception when insufficient_privilege then
      called := 'denied';
    end;
    perform pg_temp.expect('DIRECT: ' || who || ' can neither read the codes nor redeem one', 'denied denied',
                          read_codes || ' ' || called);
  end loop;
end $$;

insert into results(name, expected, actual, pass)
select 'CRON: the three cleanup jobs are scheduled', '3', count(*)::text, count(*) = 3
from cron.job
where jobname in ('redeem-code-limits-cleanup', 'redeem-code-lookups-cleanup', 'redeem-code-ip-hash-cleanup');

select name, expected, actual, case when pass then 'PASS' else 'FAIL' end as result
from results order by id;

rollback;
