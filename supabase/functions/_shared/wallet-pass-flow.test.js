/* Tests for how wallet-pass answers a request (_shared/wallet-pass-flow.ts), the caller's quota
   key (_shared/wallet-pass-quota.ts) and the database calls (_shared/wallet-pass-db.ts).

   The database and the signer are fakes that record what they were asked, so these tests prove
   the ORDER of things: a refused request never reaches the global ceiling, the global ceiling is
   only asked once a request will be signed, App Attest refuses only when WALLET_REQUIRE_ATTEST is
   on, and nothing from the card ever reaches a log. The SQL behind the calls is tested by
   supabase/tests/33-wallet-pass.sql. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadTs } = require('./test-support/load-ts.js');
const B = require('./test-support/app-attest-builder.js');

const APP_ID = 'BGDHS535L3.app.veyago.Provisum';
const SALT = 'test salt, long and random';
const NOW = new Date('2026-10-12T12:00:00Z');
const CARD = fs.readFileSync(path.join(__dirname, 'wallet-pass-request.fixture.json'));
const CA = B.chain();

let F, Q, DB, A;
test.before(async () => {
  [F, Q, DB, A] = await Promise.all([loadTs('_shared/wallet-pass-flow.ts'), loadTs('_shared/wallet-pass-quota.ts'),
    loadTs('_shared/wallet-pass-db.ts'), loadTs('_shared/app-attest.ts')]);
});

/* A database that behaves like 0071-0073, in memory. Each caller level's limit is the one the
   function passes (p_max_ip), as in SQL. */
function fakeDb({ globalLimit = 2000, unattestedLimit = 500, keyDailyLimit = 30 } = {}) {
  const db = { calls: [], attempts: new Map(), signings: 0, unattested: 0, places: [], keys: new Map(), fail: null };
  db.rpc = async (fn, args) => {
    db.calls.push(fn);
    if (db.fail === fn) throw new Error('rpc ' + fn + ' failed: 503');
    if (fn === 'note_wallet_pass_attempt') {
      const n = db.attempts.get(args.p_ip_hash) || 0;
      db.attempts.set(args.p_ip_hash, n + 1);
      return n < args.p_max_ip;
    }
    if (fn === 'take_wallet_pass_place') {
      db.places.push(args.p_attested);
      if (db.signings >= globalLimit) return false;
      if (!args.p_attested && db.unattested >= unattestedLimit) return false;
      db.signings += 1;
      if (!args.p_attested) db.unattested += 1;
      return true;
    }
    if (fn === 'register_wallet_pass_attest_key') {
      const existing = db.keys.get(args.p_key_id);
      if (existing) return existing.public_key === args.p_public_key;
      db.keys.set(args.p_key_id, { public_key: args.p_public_key, environment: args.p_environment, sign_count: 0 });
      return true;
    }
    if (fn === 'wallet_pass_attest_key') {
      const k = db.keys.get(args.p_key_id);
      return k ? [Object.assign({}, k)] : [];
    }
    if (fn === 'use_wallet_pass_attest_key') {
      const k = db.keys.get(args.p_key_id);
      if (!k) return 'unknown';
      if (k.sign_count >= args.p_counter) return 'replay';
      if ((k.uses || 0) >= keyDailyLimit) return 'limit';
      k.sign_count = args.p_counter;
      k.uses = (k.uses || 0) + 1;
      return 'ok';
    }
    throw new Error('unknown rpc ' + fn);
  };
  return db;
}

function harness({ requireAttest = false, db = fakeDb(), signFails = false } = {}) {
  const logs = [];
  const signed = [];
  const deps = {
    config: { salt: SALT, requireAttest, allowDevelopment: false, appId: APP_ID, rootPem: CA.rootPem },
    rpc: db.rpc,
    signPass: async (card) => {
      if (signFails) throw new TypeError('the certificate could not be read');
      signed.push(card);
      return new Uint8Array([0x50, 0x4b, 3, 4]);
    },
    now: () => NOW,
    random: (n) => crypto.randomBytes(n),
    log: (level, message) => logs.push(level + ' ' + message),
  };
  return { deps, db, logs, signed, send: (req) => F.handleWalletPass(req, deps) };
}

const URL_BASE = 'https://example.supabase.co/functions/v1/wallet-pass';
const post = (pathSuffix, body, headers) => new Request(URL_BASE + pathSuffix, {
  method: 'POST', body, headers: Object.assign({ 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, headers || {}),
});
const json = async (res) => JSON.parse(await res.text());

async function challengeFrom(h) {
  const res = await h.send(post('/challenge', ''));
  assert.equal(res.status, 200);
  return (await json(res)).challenge;
}

/* Attests a fresh key through the attest route; returns what a device would keep. */
async function attestedDevice(h) {
  const challenge = await challengeFrom(h);
  const made = B.attestation(CA, { appId: APP_ID, clientDataHash: B.sha256(Buffer.from(challenge)) });
  const res = await h.send(post('/attest', JSON.stringify({ keyId: made.keyId, attestation: made.attestation.toString('base64'), challenge })));
  assert.equal(res.status, 200, await res.clone().text());
  return { made, counter: 0 };
}

async function proofHeaders(h, device, body) {
  const challenge = await challengeFrom(h);
  device.counter += 1;
  const hash = B.sha256(Buffer.from(challenge), B.sha256(body));
  const assertion = B.assertion({ key: device.made.key, appId: APP_ID, counter: device.counter, clientDataHash: hash });
  return { 'x-attest-key-id': device.made.keyId, 'x-attest-challenge': challenge, 'x-attest-assertion': assertion.toString('base64') };
}

const card = () => post('', CARD);

/* ---- Unchanged behaviour ------------------------------------------------------------------------ */

test('POST only; a browser (Origin) is refused; a bad card is a 400 that touches nothing', async () => {
  const h = harness();
  assert.equal((await h.send(new Request(URL_BASE, { method: 'GET' }))).status, 405);
  assert.equal((await h.send(post('', CARD, { Origin: 'https://evil.example' }))).status, 403);
  const bad = await h.send(post('', '{"serial":"nope","name":"A"}'));
  assert.equal(bad.status, 400);
  assert.equal((await json(bad)).field, 'serial');
  assert.equal((await h.send(post('', 'not json'))).status, 400);
  assert.equal((await h.send(post('', 'x'.repeat(17 * 1024)))).status, 413);
  assert.deepEqual(h.db.calls, []);
});

test('a card is signed: the attempt counts for the IP, then the signing for the global ceiling', async () => {
  const h = harness();
  const res = await h.send(card());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.apple.pkpass');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(h.db.calls, ['note_wallet_pass_attempt', 'take_wallet_pass_place']);
  assert.deepEqual(h.db.places, [false], 'no App Attest proof: an unattested place');
  assert.equal(h.signed[0].name, 'Eleanor Hughes');
  assert.ok(h.logs.includes('info wallet-pass: attestation absent'));
});

/* ---- Item 1: refused attempts never use up the global ceiling ----------------------------------- */

test('one client hammering: refused for its IP, and never counted toward everyone else', async () => {
  const db = fakeDb({ globalLimit: 30 });
  const h = harness({ db });
  for (let i = 0; i < 20; i++) assert.equal((await h.send(card())).status, 200);
  for (let i = 0; i < 500; i++) assert.equal((await h.send(card())).status, 429);
  assert.equal(db.signings, 20, 'only the signed requests reached the global ceiling');
  const other = await h.send(post('', CARD, { 'cf-connecting-ip': '198.51.100.20' }));
  assert.equal(other.status, 200, 'another person still gets a pass');
});

test('the global ceiling refuses only once it is full of SIGNED passes', async () => {
  const db = fakeDb({ globalLimit: 2 });
  const h = harness({ db });
  const ip = (n) => ({ 'cf-connecting-ip': '192.0.2.' + n });
  assert.equal((await h.send(post('', CARD, ip(1)))).status, 200);
  assert.equal((await h.send(post('', CARD, ip(2)))).status, 200);
  const third = await h.send(post('', CARD, ip(3)));
  assert.equal(third.status, 429);
  assert.equal((await json(third)).error, 'rate-limited');
});

test('IPv6: a whole /64 is one caller, so rotating addresses inside it does not reset the limit', async () => {
  assert.equal(Q.quotaKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(Q.quotaKey('2001:DB8:0001:0002::1'), '2001:db8:1:2::/64');
  assert.equal(Q.quotaKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(Q.quotaKey('::1'), '0:0:0:0::/64');
  assert.equal(Q.quotaKey('fe80::1%en0'), 'fe80:0:0:0::/64');
  assert.equal(Q.quotaKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(Q.quotaKey('203.0.113.7'), '203.0.113.7');
  assert.equal(Q.quotaKey(' 203.0.113.7 '), '203.0.113.7');
  for (const odd of ['unknown', '', '2001:db8::1::2', '1:2:3:4:5:6:7:8:9', 'g::1', '999.1.1.1']) {
    assert.equal(Q.quotaKey(odd), 'unknown', odd);
  }
  const db = fakeDb();
  const h = harness({ db });
  for (let i = 1; i <= 20; i++) assert.equal((await h.send(post('', CARD, { 'cf-connecting-ip': '2001:db8:5:6::' + i }))).status, 200);
  assert.equal((await h.send(post('', CARD, { 'cf-connecting-ip': '2001:db8:5:6::99' }))).status, 429);
  assert.equal((await h.send(post('', CARD, { 'cf-connecting-ip': '2001:db8:5:7::1' }))).status, 200);
});

test('IPv6: a routed /56 or /48 is one caller too, so a block of /64s cannot fill the ceiling', async () => {
  assert.deepEqual(Q.quotaKeys('2001:db8:1:2a3:aaaa::1'), [
    { key: '2001:db8:1:2a3::/64', limit: 20 },
    { key: '2001:db8:1:200::/56', limit: 40 },
    { key: '2001:db8:1::/48', limit: 80 },
  ]);
  assert.deepEqual(Q.quotaKeys('203.0.113.7'), [{ key: '203.0.113.7', limit: 20 }]);
  assert.deepEqual(Q.quotaKeys('::ffff:203.0.113.7'), [{ key: '203.0.113.7', limit: 20 }]);
  assert.deepEqual(Q.quotaKeys('nonsense'), [{ key: 'unknown', limit: 20 }]);
  const db = fakeDb();
  const h = harness({ db });
  const from = (block, n) => post('', CARD, { 'cf-connecting-ip': '2001:db8:9:' + block + '::' + n });
  /* Two /64s of one /56 get their 20 each; a third /64 of that /56 gets nothing. */
  for (let i = 1; i <= 20; i++) assert.equal((await h.send(from('100', i))).status, 200);
  for (let i = 1; i <= 20; i++) assert.equal((await h.send(from('101', i))).status, 200);
  assert.equal((await h.send(from('102', 1))).status, 429, 'the /56 has had its 40');
  /* Another /56 of the same /48 carries on until the /48 has had its 80. */
  for (let i = 1; i <= 20; i++) assert.equal((await h.send(from('200', i))).status, 200);
  for (let i = 1; i <= 19; i++) assert.equal((await h.send(from('201', i))).status, 200);
  assert.equal((await h.send(from('300', 1))).status, 429, 'the /48 has had its 80 (one refusal counted too)');
  assert.equal(db.signings, 79, 'one routed /48 makes at most 80 passes an hour, far below the ceiling');
});

test('unattested requests can take only their share of the ceiling, so attested ones always find room', async () => {
  const db = fakeDb({ globalLimit: 8, unattestedLimit: 2 });
  const h = harness({ db, requireAttest: false });
  const ip = (n) => ({ 'cf-connecting-ip': '192.0.2.' + n });
  assert.equal((await h.send(post('', CARD, ip(1)))).status, 200);
  assert.equal((await h.send(post('', CARD, ip(2)))).status, 200);
  const third = await h.send(post('', CARD, ip(3)));
  assert.equal(third.status, 429, 'the unattested share is full');
  const device = await attestedDevice(h);
  const attested = await h.send(post('', CARD, Object.assign(ip(4), await proofHeaders(h, device, CARD))));
  assert.equal(attested.status, 200, 'a genuine app still gets its pass while the switch is off');
  assert.deepEqual(db.places, [false, false, false, true]);
});

test('one attested key makes at most its daily share of passes', async () => {
  const on = harness({ requireAttest: true, db: fakeDb({ keyDailyLimit: 2 }) });
  const device = await attestedDevice(on);
  for (let i = 0; i < 2; i++) assert.equal((await on.send(post('', CARD, await proofHeaders(on, device, CARD)))).status, 200);
  const third = await on.send(post('', CARD, await proofHeaders(on, device, CARD)));
  assert.equal(third.status, 429);
  assert.equal((await json(third)).error, 'rate-limited');
  assert.ok(on.logs.includes('warn wallet-pass: refused, attestation limited'));
  /* Switched off, a key over its share counts as unattested, under that share of the ceiling. */
  const off = harness({ requireAttest: false, db: fakeDb({ keyDailyLimit: 1 }) });
  const other = await attestedDevice(off);
  assert.equal((await off.send(post('', CARD, await proofHeaders(off, other, CARD)))).status, 200);
  assert.equal((await off.send(post('', CARD, await proofHeaders(off, other, CARD)))).status, 200);
  assert.deepEqual(off.db.places, [true, false]);
  assert.ok(off.logs.includes('info wallet-pass: attestation limited'));
});

test('the client IP comes from the edge headers only: cf-connecting-ip, else the last x-forwarded-for hop', () => {
  const headers = (h) => new Headers(h);
  assert.equal(Q.clientIp(headers({ 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-for': '10.0.0.1' })), '192.0.2.1');
  assert.equal(Q.clientIp(headers({ 'x-forwarded-for': '10.0.0.1, 192.0.2.9' })), '192.0.2.9');
  assert.equal(Q.clientIp(headers({})), 'unknown');
});

/* ---- Item 3: App Attest, enforced only when switched on ---------------------------------------- */

test('switched off (the default): a pass without attestation is signed', async () => {
  const h = harness({ requireAttest: false });
  assert.equal((await h.send(card())).status, 200);
});

test('switched on: no attestation is a 403 that counts for the IP but never for the global ceiling', async () => {
  const h = harness({ requireAttest: true });
  const res = await h.send(card());
  assert.equal(res.status, 403);
  assert.equal((await json(res)).error, 'attest-required');
  assert.deepEqual(h.db.calls, ['note_wallet_pass_attempt']);
  assert.equal(h.signed.length, 0);
});

test('switched on: attest once, then each request carries an assertion over its own body', async () => {
  const h = harness({ requireAttest: true });
  const device = await attestedDevice(h);
  assert.equal(h.db.keys.get(device.made.keyId).environment, 'production');
  const headers = await proofHeaders(h, device, CARD);
  const res = await h.send(post('', CARD, headers));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(h.db.keys.get(device.made.keyId).sign_count, 1);
  assert.ok(h.logs.includes('info wallet-pass: attestation ok'));
  /* The same assertion again (a replay) is refused: its count no longer rises. */
  const replay = await h.send(post('', CARD, headers));
  assert.equal(replay.status, 403);
  assert.equal((await json(replay)).error, 'attest-invalid');
  /* An assertion made for one body does not cover another. */
  const other = Buffer.from(CARD.toString().replace('Eleanor', 'Someone'));
  const moved = await h.send(post('', other, await proofHeaders(h, device, CARD)));
  assert.equal(moved.status, 403);
  assert.ok(h.logs.includes('warn wallet-pass: refused, attestation invalid:signature'));
  assert.equal(h.signed.length, 1);
});

test('switched on: a key the server does not know asks the app to attest again', async () => {
  const h = harness({ requireAttest: true });
  const device = await attestedDevice(h);
  h.db.keys.clear();
  const res = await h.send(post('', CARD, await proofHeaders(h, device, CARD)));
  assert.equal(res.status, 403);
  assert.equal((await json(res)).error, 'attest-unknown-key');
});

test('switched on: a stale or forged challenge, or half the headers, is refused', async () => {
  const h = harness({ requireAttest: true });
  const device = await attestedDevice(h);
  const headers = await proofHeaders(h, device, CARD);
  const later = harness({ requireAttest: true, db: h.db });
  later.deps.now = () => new Date(NOW.getTime() + 10 * 60_000);
  assert.equal((await later.send(post('', CARD, headers))).status, 403);
  assert.ok(later.logs.includes('warn wallet-pass: refused, attestation invalid:challenge'));
  const half = { 'x-attest-key-id': headers['x-attest-key-id'] };
  assert.equal((await h.send(post('', CARD, half))).status, 403);
  /* Base64 of an impossible length is a refusal, never a server error. */
  const fresh = await proofHeaders(h, device, CARD);
  const cut = await h.send(post('', CARD, Object.assign({}, fresh, { 'x-attest-assertion': 'A' })));
  assert.equal(cut.status, 403);
  assert.ok(h.logs.includes('warn wallet-pass: refused, attestation invalid:format'));
  const badAttestation = await h.send(post('/attest', JSON.stringify({ keyId: device.made.keyId, attestation: 'A', challenge: fresh['x-attest-challenge'] })));
  assert.equal(badAttestation.status, 400);
});

test('switched off: a failing assertion is logged and the pass is still signed', async () => {
  const h = harness({ requireAttest: false });
  const device = await attestedDevice(h);
  const headers = await proofHeaders(h, device, CARD);
  headers['x-attest-assertion'] = B.assertion({ key: device.made.key, appId: APP_ID, counter: 9, clientDataHash: B.sha256('x') }).toString('base64');
  assert.equal((await h.send(post('', CARD, headers))).status, 200);
  assert.ok(h.logs.includes('info wallet-pass: attestation invalid:signature'));
});

test('the attest route: refuses a bad challenge or attestation, counts for the IP, stores only key, point and environment', async () => {
  const h = harness();
  const challenge = await challengeFrom(h);
  const made = B.attestation(CA, { appId: APP_ID, clientDataHash: B.sha256(Buffer.from(challenge)) });
  const body = (extra) => JSON.stringify(Object.assign({ keyId: made.keyId, attestation: made.attestation.toString('base64'), challenge }, extra));
  const wrongHash = await h.send(post('/attest', body({ challenge: await challengeFrom(h) })));
  assert.equal(wrongHash.status, 403);
  assert.equal((await json(wrongHash)).error, 'attest-invalid');
  assert.ok(h.logs.includes('warn wallet-pass: attest refused: nonce'));
  assert.equal((await h.send(post('/attest', body({ challenge: 'forged' })))).status, 403);
  assert.equal((await h.send(post('/attest', body({ keyId: 42 })))).status, 400);
  assert.equal((await h.send(post('/attest', body()))).status, 200);
  assert.deepEqual([...h.db.keys.values()][0], { public_key: made.publicKey, environment: 'production', sign_count: 0 });
  assert.equal((await h.send(post('/attest', body()))).status, 200, 'the same attestation again is fine (a retry)');
  assert.ok(h.db.calls.every((c) => c !== 'take_wallet_pass_place'), 'attesting never uses the global ceiling');
  assert.equal(h.db.calls.filter((c) => c === 'note_wallet_pass_attempt').length, 4, 'the 400 touched nothing');
});

/* ---- Failures stay quiet about the card ----------------------------------------------------------- */

test('the database or the signer failing is a 500 that logs no card text', async () => {
  const db = fakeDb();
  db.fail = 'note_wallet_pass_attempt';
  const h = harness({ db });
  assert.equal((await h.send(card())).status, 500);
  const s = harness({ signFails: true });
  assert.equal((await s.send(card())).status, 500);
  for (const line of h.logs.concat(s.logs)) {
    assert.ok(!/Eleanor|Hughes|Penicillin|Shellfish|614/.test(line), line);
  }
  assert.ok(s.logs.includes('error wallet-pass: could not build the pass: TypeError'));
});

test('the database calls: PostgREST rpc with the service key, and errors that carry only the status', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return url.endsWith('/broken') ? new Response('{"message":"secret detail"}', { status: 500 })
      : new Response('true', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const rpc = DB.postgrestRpc(fakeFetch, 'https://ref.supabase.co/', 'service-key');
  assert.equal(await rpc('note_wallet_pass_attempt', { p_ip_hash: 'ab' }), true);
  assert.equal(seen[0].url, 'https://ref.supabase.co/rest/v1/rpc/note_wallet_pass_attempt');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.apikey, 'service-key');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer service-key');
  assert.equal(seen[0].init.body, '{"p_ip_hash":"ab"}');
  await assert.rejects(rpc('broken', {}), (err) => err.message === 'rpc broken failed: 500');
  await assert.rejects(rpc('../x', {}), /function name/);
});
