/* Tests for how redeem-code answers a request (_shared/redeem-code-flow.ts).

   The database and the signer are fakes that record what they were asked, so these tests prove the
   ORDER of things: a malformed code or a typo never reaches the database, every attempt counts for
   its caller at each level, a blocked caller is refused, only then is the global ceiling asked, an
   unknown code counts as a wrong guess, App Attest refuses only when REDEEM_REQUIRE_ATTEST is on, and
   nothing from the request (the code, its hash, an IP) ever reaches a log. The SQL behind the calls
   is tested by supabase/tests/34-redeem-codes.sql. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { loadTs } = require('./test-support/load-ts.js');
const B = require('./test-support/app-attest-builder.js');

const APP_ID = 'BGDHS535L3.app.veyago.Provisum';
const SALT = 'test salt, long and random';
const NOW = new Date('2026-10-15T12:00:00Z');
const PEPPER_HEX = 'cd'.repeat(32);
const CODE = 'ZXX1EZW1V4BA';
const OTHER_CODE = 'JYKMBN9B72W9';
const TOKEN_ID = '3f2b8c1e-5d4a-4b6f-9e2d-7a1c0b9d8e6f';

let F, R, C;
test.before(async () => {
  [F, R, C] = await Promise.all([loadTs('_shared/redeem-code-flow.ts'), loadTs('_shared/redeem-code.ts'),
    loadTs('_shared/app-attest-challenge.ts')]);
});

const hmacHex = (code) => '\\x' + crypto.createHmac('sha256', Buffer.from(PEPPER_HEX, 'hex')).update(code).digest('hex');

/* A database that behaves like 0074 (and 0072's key calls), in memory. */
function fakeDb({ codes = {}, globalLimit = 3000, unattestedLimit = 1000 } = {}) {
  const db = { calls: [], args: [], attempts: new Map(), wrong: new Map(), blocked: new Set(), lookups: [],
               codes: new Map(), keys: new Map(), fail: null };
  for (const [code, row] of Object.entries(codes)) {
    db.codes.set(hmacHex(code), Object.assign({ id: TOKEN_ID, plan: 'year', days: 365, max: 1, count: 0 }, row));
  }
  db.rpc = async (fn, args) => {
    db.calls.push(fn);
    db.args.push(args);
    if (db.fail === fn) throw new Error('rpc ' + fn + ' failed: 503');
    if (fn === 'note_redeem_attempt') {
      const n = db.attempts.get(args.p_ip_hash) || 0;
      db.attempts.set(args.p_ip_hash, n + 1);
      return n < args.p_max_ip && !db.blocked.has(args.p_ip_hash);
    }
    if (fn === 'note_redeem_wrong_guess') {
      const n = (db.wrong.get(args.p_ip_hash) || 0) + 1;
      db.wrong.set(args.p_ip_hash, n);
      if (n >= args.p_max_wrong) db.blocked.add(args.p_ip_hash);
      return db.blocked.has(args.p_ip_hash);
    }
    if (fn === 'take_redeem_lookup') {
      db.lookups.push(args.p_attested);
      const unattested = db.lookups.filter((a) => !a).length;
      if (db.lookups.length > globalLimit || (!args.p_attested && unattested > unattestedLimit)) {
        db.lookups.pop();
        return false;
      }
      return true;
    }
    if (fn === 'redeem_code_atomic') {
      const row = db.codes.get(args.p_code_hash);
      if (!row) return [{ outcome: 'unknown', token_id: null, plan: null, days: null }];
      if (row.outcome) return [{ outcome: row.outcome, token_id: null, plan: null, days: null }];
      if (row.count >= row.max) return [{ outcome: 'used', token_id: null, plan: null, days: null }];
      row.count += 1;
      return [{ outcome: 'ok', token_id: row.id, plan: row.plan, days: row.days }];
    }
    if (fn === 'wallet_pass_attest_key') {
      const k = db.keys.get(args.p_key_id);
      return k ? [Object.assign({}, k)] : [];
    }
    if (fn === 'advance_wallet_pass_attest_counter') {
      const k = db.keys.get(args.p_key_id);
      if (!k || k.sign_count >= args.p_counter) return false;
      k.sign_count = args.p_counter;
      return true;
    }
    throw new Error('unknown rpc ' + fn);
  };
  return db;
}

function harness({ enabled = true, requireAttest = false, attest = true, db = fakeDb({ codes: { [CODE]: {} } }) } = {}) {
  const logs = [];
  const signed = [];
  const deps = {
    config: {
      enabled, requireAttest, pepper: R.pepperBytes(PEPPER_HEX),
      attest: attest ? { salt: SALT, appId: APP_ID, allowDevelopment: false } : null,
    },
    rpc: db.rpc,
    signToken: async (payload) => {
      signed.push(payload);
      return 'signed.' + Buffer.from(payload).toString('base64url');
    },
    now: () => NOW,
    log: (level, message) => logs.push(level + ' ' + message),
  };
  return { deps, db, logs, signed, send: (req) => F.handleRedeemCode(req, deps) };
}

const URL_BASE = 'https://example.supabase.co/functions/v1/redeem-code';
const post = (body, headers) => new Request(URL_BASE, {
  method: 'POST', body, headers: Object.assign({ 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, headers || {}),
});
const redeem = (code, headers) => post(JSON.stringify({ code }), headers);
const json = async (res) => JSON.parse(await res.text());

/* ---- The door ------------------------------------------------------------------------------------ */

test('POST only; a browser (Origin) is refused; REDEEM_ENABLED=off answers 503; none of it touches the database', async () => {
  const h = harness();
  assert.equal((await h.send(new Request(URL_BASE, { method: 'GET' }))).status, 405);
  const browser = await h.send(redeem('PV-ZXX1-EZW1-V4BA', { Origin: 'https://evil.example' }));
  assert.equal(browser.status, 403);
  assert.equal(browser.headers.get('access-control-allow-origin'), null, 'no CORS headers');
  const off = harness({ enabled: false });
  const answer = await off.send(redeem('PV-ZXX1-EZW1-V4BA'));
  assert.equal(answer.status, 503);
  assert.equal((await json(answer)).error, 'unavailable');
  assert.deepEqual(h.db.calls.concat(off.db.calls), []);
});

test('not a code, a typo, an oversized body or unreadable JSON is a 400 or 413 that touches nothing', async () => {
  const h = harness();
  for (const body of [JSON.stringify({ code: 'PV-ZXX1-EZW1-V4BB' }), JSON.stringify({ code: 'hello' }), JSON.stringify({}),
                      JSON.stringify({ code: 42 }), JSON.stringify('PV-ZXX1-EZW1-V4BA'), 'not json']) {
    const res = await h.send(post(body));
    assert.equal(res.status, 400, body);
    assert.equal((await json(res)).error, 'invalid');
  }
  assert.equal((await h.send(post('x'.repeat(2048)))).status, 413);
  assert.deepEqual(h.db.calls, []);
});

/* ---- Redeeming ----------------------------------------------------------------------------------- */

test('a code is redeemed: counted for the caller, a place taken, then the token signed with the code\'s grant', async () => {
  const h = harness();
  const res = await h.send(redeem('pv-zxx1-ezwi-v4ba'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('set-cookie'), null);
  const body = await json(res);
  assert.equal(body.ok, true);
  assert.match(body.token, /^signed\./);
  assert.deepEqual(h.db.calls, ['note_redeem_attempt', 'take_redeem_lookup', 'redeem_code_atomic']);
  const atomic = h.db.args[2];
  assert.equal(atomic.p_code_hash, hmacHex(CODE), 'the HMAC of the canonical code, as bytea');
  assert.match(atomic.p_ip_hash, /^\\x[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(h.signed[0]), { v: 1, id: TOKEN_ID, plan: 'year', iat: Math.floor(NOW.getTime() / 1000), days: 365 });
  assert.deepEqual(Object.keys(JSON.parse(h.signed[0])), ['v', 'id', 'plan', 'iat', 'days'], 'the app\'s key order');
});

test('each outcome has its answer: used 409, unknown/expired/disabled one 404, and a lifetime grant carries 0 days', async () => {
  const db = fakeDb({ codes: { [CODE]: { plan: 'lifetime', days: 0 }, [OTHER_CODE]: { outcome: 'expired' } } });
  const h = harness({ db });
  assert.equal((await h.send(redeem(CODE))).status, 200);
  assert.deepEqual(JSON.parse(h.signed[0]).days, 0);
  const used = await h.send(redeem(CODE, { 'cf-connecting-ip': '198.51.100.2' }));
  assert.equal(used.status, 409);
  assert.equal((await json(used)).error, 'used');
  const expired = await h.send(redeem(OTHER_CODE));
  assert.equal(expired.status, 404);
  assert.equal((await json(expired)).error, 'not-found');
  db.codes.get(hmacHex(OTHER_CODE)).outcome = 'disabled';
  assert.equal((await json(await h.send(redeem(OTHER_CODE)))).error, 'not-found');
  const unknown = await h.send(redeem('PV-4X8S-ENMF-NJ77'));
  assert.equal(unknown.status, 404);
  assert.equal((await json(unknown)).error, 'not-found', 'unknown and expired read the same');
  assert.ok(h.db.calls.includes('note_redeem_wrong_guess'));
  assert.equal(h.db.calls.filter((c) => c === 'note_redeem_wrong_guess').length, 1, 'only the unknown code is a wrong guess');
});

test('a database answer with no outcome, or a failing call, is a 500 that logs no code, hash or IP', async () => {
  const db = fakeDb({ codes: { [CODE]: {} } });
  const original = db.rpc;
  db.rpc = async (fn, args) => (fn === 'redeem_code_atomic' ? [] : original(fn, args));
  const h = harness({ db });
  assert.equal((await h.send(redeem(CODE))).status, 500);
  const failing = fakeDb({ codes: { [CODE]: {} } });
  failing.fail = 'take_redeem_lookup';
  const f = harness({ db: failing });
  assert.equal((await f.send(redeem(CODE))).status, 500);
  assert.ok(f.logs.includes('error redeem-code: request failed: rpc take_redeem_lookup failed: 503'));
  for (const line of h.logs.concat(f.logs)) {
    assert.ok(!/ZXX1|EZW1|V4BA|203\.0\.113|\\x[0-9a-f]{8}/i.test(line), line);
  }
});

/* ---- Limits -------------------------------------------------------------------------------------- */

test('one caller gets its hourly attempts, then 429, and a refused attempt never takes a place under the ceiling', async () => {
  const db = fakeDb({ codes: { [CODE]: { max: 100 } } });
  const h = harness({ db });
  const caller = { 'cf-connecting-ip': '192.0.2.1' };
  for (let i = 0; i < F.REDEEM_LIMITS.address; i++) assert.equal((await h.send(redeem(CODE, caller))).status, 200);
  const over = await h.send(redeem(CODE, caller));
  assert.equal(over.status, 429);
  assert.equal(db.lookups.length, F.REDEEM_LIMITS.address, 'the refused attempt took no place');
  assert.equal((await h.send(redeem(CODE, { 'cf-connecting-ip': '192.0.2.2' }))).status, 200, 'another caller still redeems');
});

test('five unknown codes in an hour block the caller, before any lookup', async () => {
  const db = fakeDb({ codes: { [CODE]: { max: 100 } } });
  const h = harness({ db });
  const ip = { 'cf-connecting-ip': '198.51.100.9' };
  for (let i = 0; i < 4; i++) assert.equal((await h.send(redeem('PV-4X8S-ENMF-NJ77', ip))).status, 404);
  /* The fifth unknown code blocks this caller: from now on it is refused before any lookup. */
  assert.equal((await h.send(redeem('PV-4X8S-ENMF-NJ77', ip))).status, 404);
  const lookups = db.lookups.length;
  const blocked = await h.send(redeem(CODE, ip));
  assert.equal(blocked.status, 429);
  assert.equal((await json(blocked)).error, 'rate-limited');
  assert.equal(db.lookups.length, lookups, 'a refused caller takes no place');
});

test('IPv6: the /64, /56 and /48 each count, with the redeem limits; the /64 is the caller on the redemption', async () => {
  const db = fakeDb({ codes: { [CODE]: {} } });
  const h = harness({ db });
  await h.send(redeem(CODE, { 'cf-connecting-ip': '2001:db8:1:2a3:aaaa::1' }));
  const notes = db.args.filter((a, i) => db.calls[i] === 'note_redeem_attempt');
  assert.deepEqual(notes.map((a) => a.p_max_ip), [F.REDEEM_LIMITS.address, F.REDEEM_LIMITS.block56, F.REDEEM_LIMITS.block48]);
  assert.equal(new Set(notes.map((a) => a.p_ip_hash)).size, 3);
  const atomic = db.args[db.calls.indexOf('redeem_code_atomic')];
  assert.equal(atomic.p_ip_hash, notes[0].p_ip_hash);
  /* Many /64s of one /56 get the /56's attempts between them; the /56 then refuses. */
  const fresh = fakeDb({ codes: { '5FZBK6ET1TEV': { max: 1000 } } });
  const g = harness({ db: fresh });
  let refused = 0;
  for (let i = 0; i < F.REDEEM_LIMITS.block56 + 10; i++) {
    const res = await g.send(redeem('PV-5FZB-K6ET-1TEV', { 'cf-connecting-ip': '2001:db8:9:' + (0x100 + i).toString(16) + '::1' }));
    if (res.status === 429) refused += 1;
  }
  assert.equal(refused, 10, 'the /56 has a limit of its own');
  /* An unknown code is a wrong guess for the /64 alone, never for the /56 or /48 it sits in. */
  const pool = fakeDb({ codes: {} });
  const k = harness({ db: pool });
  await k.send(redeem('PV-4X8S-ENMF-NJ77', { 'cf-connecting-ip': '2001:db8:7:1::1' }));
  const guesses = pool.args.filter((a, i) => pool.calls[i] === 'note_redeem_wrong_guess');
  const levels = pool.args.filter((a, i) => pool.calls[i] === 'note_redeem_attempt').map((a) => a.p_ip_hash);
  assert.deepEqual(guesses.map((a) => a.p_ip_hash), [levels[0]]);
});

test('unattested lookups take only their share of the ceiling', async () => {
  const db = fakeDb({ codes: { [CODE]: { max: 100 } }, globalLimit: 5, unattestedLimit: 2 });
  const h = harness({ db });
  const ip = (n) => ({ 'cf-connecting-ip': '192.0.2.' + n });
  assert.equal((await h.send(redeem(CODE, ip(1)))).status, 200);
  assert.equal((await h.send(redeem(CODE, ip(2)))).status, 200);
  assert.equal((await h.send(redeem(CODE, ip(3)))).status, 429);
  assert.deepEqual(db.lookups, [false, false]);
});

/* ---- App Attest ---------------------------------------------------------------------------------- */

const CA = B.chain();

/* A device whose key the Wallet service already took (0072's table). */
function attestedDevice(db) {
  const made = B.attestation(CA, { appId: APP_ID, clientDataHash: B.sha256(Buffer.from('x')) });
  db.keys.set(made.keyId, { public_key: made.publicKey, environment: 'production', sign_count: 0 });
  return { made, counter: 0 };
}

async function proofHeaders(device, body) {
  const challenge = await C.issueChallenge(SALT, NOW, crypto.randomBytes(16));
  device.counter += 1;
  const assertion = B.assertion({ key: device.made.key, appId: APP_ID, counter: device.counter,
                                  clientDataHash: B.sha256(Buffer.from(challenge), B.sha256(body)) });
  return { 'x-attest-key-id': device.made.keyId, 'x-attest-challenge': challenge, 'x-attest-assertion': assertion.toString('base64') };
}

test('switched off (the default): no proof is fine, and is logged as absent', async () => {
  const h = harness();
  assert.equal((await h.send(redeem(CODE))).status, 200);
  assert.ok(h.logs.includes('info redeem-code: attestation absent'));
});

test('switched on: no proof is a 403 attest-required that counts for the caller but takes no place', async () => {
  const h = harness({ requireAttest: true });
  const res = await h.send(redeem(CODE));
  assert.equal(res.status, 403);
  assert.equal((await json(res)).error, 'attest-required');
  assert.deepEqual(h.db.calls, ['note_redeem_attempt']);
});

test('switched on: a genuine assertion over this body redeems, attested; a replay or another body is refused', async () => {
  const db = fakeDb({ codes: { [CODE]: { max: 5 } } });
  const h = harness({ requireAttest: true, db });
  const device = attestedDevice(db);
  const body = Buffer.from(JSON.stringify({ code: R.formatted(CODE) }));
  const headers = await proofHeaders(device, body);
  const res = await h.send(post(body, headers));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(db.lookups, [true]);
  assert.equal(db.keys.get(device.made.keyId).sign_count, 1);
  assert.ok(h.logs.includes('info redeem-code: attestation ok'));
  const replay = await h.send(post(body, headers));
  assert.equal(replay.status, 403);
  assert.equal((await json(replay)).error, 'attest-invalid');
  const other = Buffer.from(JSON.stringify({ code: R.formatted(OTHER_CODE) }));
  const moved = await h.send(post(other, await proofHeaders(device, body)));
  assert.equal(moved.status, 403);
  assert.ok(h.logs.includes('warn redeem-code: refused, attestation invalid:signature'));
});

test('switched on: an unknown key asks the app to attest again; without the Wallet secrets it is unavailable', async () => {
  const db = fakeDb({ codes: { [CODE]: {} } });
  const h = harness({ requireAttest: true, db });
  const device = attestedDevice(db);
  db.keys.clear();
  const body = Buffer.from(JSON.stringify({ code: R.formatted(CODE) }));
  const res = await h.send(post(body, await proofHeaders(device, body)));
  assert.equal(res.status, 403);
  assert.equal((await json(res)).error, 'attest-unknown-key');
  const bare = harness({ requireAttest: true, attest: false });
  const answer = await bare.send(post(body, await proofHeaders(device, body)));
  assert.equal(answer.status, 503);
});

test('switched off: a failing proof is logged and the code still redeems, as unattested', async () => {
  const db = fakeDb({ codes: { [CODE]: {} } });
  const h = harness({ db });
  const device = attestedDevice(db);
  const body = Buffer.from(JSON.stringify({ code: R.formatted(CODE) }));
  const headers = await proofHeaders(device, Buffer.from('another body'));
  assert.equal((await h.send(post(body, headers))).status, 200);
  assert.ok(h.logs.includes('info redeem-code: attestation invalid:signature'));
  assert.deepEqual(db.lookups, [false]);
});
