/* Tests for App Attest on the server: _shared/der.ts and _shared/cbor.ts (the readers),
   _shared/x509-ec.ts (the certificate chain), _shared/app-attest.ts (Apple's attestation and
   assertion checks, step by step) and _shared/app-attest-challenge.ts (the server's challenge).

   Two kinds of evidence. Real objects Apple issued to a test app (app-attest-vectors.fixture.json)
   prove the reader and the checks agree with Apple: the chain ends at the pinned Apple root, the
   nonce, key id, App ID hash and environment all match, and a real Secure Enclave assertion
   verifies. Constructed objects (test-support/app-attest-builder.js) bend one thing at a time, so
   every refusal has a test where only that check can fail. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadTs } = require('./test-support/load-ts.js');
const B = require('./test-support/app-attest-builder.js');

const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'app-attest-vectors.fixture.json'), 'utf8'));
const APP_ID = 'BGDHS535L3.app.veyago.Provisum';
const NOW = new Date('2026-10-12T12:00:00Z');

let A, D, C, X, H;
test.before(async () => {
  [A, D, C, X, H] = await Promise.all([loadTs('_shared/app-attest.ts'), loadTs('_shared/der.ts'),
    loadTs('_shared/cbor.ts'), loadTs('_shared/x509-ec.ts'), loadTs('_shared/app-attest-challenge.ts')]);
});

const bytes = (b64) => new Uint8Array(Buffer.from(b64, 'base64'));
const policy = (extra) => Object.assign({ appId: APP_ID, allowDevelopment: false, now: NOW }, extra || {});

/* ---- Apple's own objects --------------------------------------------------------------------- */

const realPolicy = (extra) => policy(Object.assign({ appId: V.appId, now: new Date(V.validAt) }, extra || {}));
const realHash = (v) => crypto.createHash('sha256').update(Buffer.from(v.challenge, 'base64')).digest();

test('the pinned root is Apple App Attestation Root CA, and it signed itself', async () => {
  const der = D.pemToDer(A.APPLE_APP_ATTEST_ROOT_PEM);
  const x = new crypto.X509Certificate(Buffer.from(der));
  assert.match(x.subject, /CN=Apple App Attestation Root CA/);
  assert.equal(x.fingerprint256,
    '1C:B9:82:3B:A2:8B:A6:AD:2D:33:A0:06:94:1D:E2:AE:4F:51:3E:F1:D4:E8:31:B9:F7:E0:FA:7B:62:42:C9:32');
  const root = X.parseCertificate(der);
  assert.equal(root.curve, 'P-384');
  assert.equal(await X.verifySignedBy(root, root), true);
});

test('a real production attestation from Apple verifies, down to the pinned root', async () => {
  const r = await A.verifyAttestation(bytes(V.production.attestation), V.production.keyId, realHash(V.production), realPolicy());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.key.keyId, V.production.keyId);
  assert.equal(r.key.environment, 'production');
  const point = bytes(r.key.publicKey);
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
});

test('a real development attestation: refused unless development keys are allowed', async () => {
  const input = [bytes(V.development.attestation), V.development.keyId, realHash(V.development)];
  assert.deepEqual(await A.verifyAttestation(...input, realPolicy()), { ok: false, reason: 'environment' });
  const r = await A.verifyAttestation(...input, realPolicy({ allowDevelopment: true }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.key.environment, 'development');
});

test('the real attestation, each check failing on its own', async () => {
  const att = bytes(V.production.attestation);
  const hash = realHash(V.production);
  const refuse = async (reason, ...args) => assert.deepEqual(await A.verifyAttestation(...args), { ok: false, reason });
  await refuse('nonce', att, V.production.keyId, crypto.createHash('sha256').update('another challenge').digest(), realPolicy());
  await refuse('key-id', att, V.development.keyId, hash, realPolicy());
  await refuse('app-id', att, V.production.keyId, hash, realPolicy({ appId: APP_ID }));
  await refuse('expired', att, V.production.keyId, hash, realPolicy({ now: NOW }));
  await refuse('chain', att, V.production.keyId, hash, realPolicy({ rootPem: B.chain().rootPem }));
});

test('a real Secure Enclave assertion verifies: SHA-256 over the nonce, as Apple signs it', async () => {
  const spki = crypto.createPublicKey(V.assertion.publicKeyPem).export({ type: 'spki', format: 'der' });
  const key = { publicKey: Buffer.from(spki.subarray(-65)).toString('base64'), signCount: 0 };
  const hash = crypto.createHash('sha256').update(V.assertion.payload).digest();
  const as = bytes(V.assertion.assertion);
  assert.deepEqual(await A.verifyAssertion(as, hash, key, { appId: V.appId }), { ok: true, counter: 1 });
  assert.deepEqual(await A.verifyAssertion(as, hash, Object.assign({}, key, { signCount: 1 }), { appId: V.appId }),
    { ok: false, reason: 'counter' });
  assert.deepEqual(await A.verifyAssertion(as, crypto.createHash('sha256').update('other').digest(), key, { appId: V.appId }),
    { ok: false, reason: 'signature' });
  assert.deepEqual(await A.verifyAssertion(as, hash, key, { appId: APP_ID }), { ok: false, reason: 'app-id' });
});

/* ---- Constructed objects: one check at a time ------------------------------------------------- */

const CA = B.chain();
const HASH = crypto.createHash('sha256').update('challenge').digest();
const make = (bend) => B.attestation(CA, { appId: APP_ID, clientDataHash: HASH, bend });
const verifyMade = (made, extra, keyId, hash) =>
  A.verifyAttestation(made.attestation, keyId || made.keyId, hash || HASH, policy(Object.assign({ rootPem: CA.rootPem }, extra || {})));

test('a constructed attestation verifies, and gives back the key to store', async () => {
  const made = make();
  assert.deepEqual(await verifyMade(made), { ok: true, key: { keyId: made.keyId, publicKey: made.publicKey, environment: 'production' } });
});

test('refused: the chain does not end at the pinned root', async () => {
  const other = B.chain();
  assert.deepEqual(await verifyMade(make({ leafIssuer: other.intermediate.privateKey })), { ok: false, reason: 'chain' });
  assert.deepEqual(await verifyMade(make(), { rootPem: other.rootPem }), { ok: false, reason: 'chain' });
  /* The leaf presented as its own issuer, or the root's own certificate in the intermediate's place. */
  assert.deepEqual(await verifyMade(make({ x5c: (leaf) => [leaf, leaf] })), { ok: false, reason: 'chain' });
  /* A non-CA certificate the root signed cannot issue credential certificates. */
  const notCa = B.certificate({ subject: CA.intermediate.publicKey, issuer: CA.root.privateKey, subjectName: 'Test CA 1',
                                issuerName: 'Test Root', ca: false, hash: 'sha384' });
  assert.deepEqual(await verifyMade(make({ x5c: (leaf) => [leaf, notCa] })), { ok: false, reason: 'chain' });
});

test('refused: a credential certificate outside its dates', async () => {
  assert.deepEqual(await verifyMade(make({ notAfter: new Date('2025-01-01T00:00:00Z') })), { ok: false, reason: 'expired' });
});

test('refused: nonce, key id, App ID, counter, environment, credential id', async () => {
  assert.deepEqual(await verifyMade(make(), {}, null, crypto.createHash('sha256').update('x').digest()), { ok: false, reason: 'nonce' });
  assert.deepEqual(await verifyMade(make({ noNonce: true })), { ok: false, reason: 'nonce' });
  assert.deepEqual(await verifyMade(make({ nonceValue: B.seq(B.tlv(0xa2, B.tlv(0x04, HASH))) })), { ok: false, reason: 'nonce' });
  assert.deepEqual(await verifyMade(make(), {}, B.sha256('another key').toString('base64')), { ok: false, reason: 'key-id' });
  assert.deepEqual(await verifyMade(make({ appId: 'BGDHS535L3.app.veyago.Other' })), { ok: false, reason: 'app-id' });
  assert.deepEqual(await verifyMade(make({ counter: 1 })), { ok: false, reason: 'counter' });
  assert.deepEqual(await verifyMade(make({ aaguid: Buffer.alloc(16) })), { ok: false, reason: 'environment' });
  assert.deepEqual(await verifyMade(make({ aaguid: B.AAGUID.development })), { ok: false, reason: 'environment' });
  assert.equal((await verifyMade(make({ aaguid: B.AAGUID.development }), { allowDevelopment: true })).key.environment, 'development');
  assert.deepEqual(await verifyMade(make({ credentialId: B.sha256('not the key') })), { ok: false, reason: 'credential-id' });
});

test('refused as unreadable: wrong format, one certificate, a P-384 credential key, no attested data, garbage', async () => {
  assert.deepEqual(await verifyMade(make({ fmt: 'packed' })), { ok: false, reason: 'format' });
  assert.deepEqual(await verifyMade(make({ x5c: (leaf) => [leaf] })), { ok: false, reason: 'format' });
  assert.deepEqual(await verifyMade(make({ leafCurve: 'P-384' })), { ok: false, reason: 'format' });
  assert.deepEqual(await verifyMade(make({ flags: 0 })), { ok: false, reason: 'format' });
  for (const junk of [new Uint8Array(0), new Uint8Array([0xa0]), new Uint8Array(500).fill(0x41), B.cbor([1, 2, 3])]) {
    assert.deepEqual(await A.verifyAttestation(junk, make().keyId, HASH, policy({ rootPem: CA.rootPem })), { ok: false, reason: 'format' });
  }
  const made = make();
  const trailing = new Uint8Array([...made.attestation, 0]);
  assert.deepEqual(await A.verifyAttestation(trailing, made.keyId, HASH, policy({ rootPem: CA.rootPem })), { ok: false, reason: 'format' });
});

test('assertions: verified with the stored key, the count must rise, every byte matters', async () => {
  const made = make();
  const stored = { publicKey: made.publicKey, signCount: 4 };
  const as = (counter, bend) => B.assertion({ key: made.key, appId: APP_ID, counter, clientDataHash: HASH, bend });
  const check = (a, key, hash) => A.verifyAssertion(a, hash || HASH, key || stored, { appId: APP_ID });
  assert.deepEqual(await check(as(5)), { ok: true, counter: 5 });
  assert.deepEqual(await check(as(4)), { ok: false, reason: 'counter' });
  assert.deepEqual(await check(as(3)), { ok: false, reason: 'counter' });
  assert.deepEqual(await check(as(5), null, B.sha256('another body')), { ok: false, reason: 'signature' });
  assert.deepEqual(await check(as(5), { publicKey: make().publicKey, signCount: 4 }), { ok: false, reason: 'signature' });
  const other = B.assertion({ key: made.key, appId: 'BGDHS535L3.app.veyago.Other', counter: 5, clientDataHash: HASH });
  assert.deepEqual(await check(other), { ok: false, reason: 'app-id' });
  const short = as(5, { authData: Buffer.alloc(36) });
  assert.deepEqual(await check(short), { ok: false, reason: 'format' });
  assert.deepEqual(await check(B.cbor({ signature: Buffer.alloc(8) })), { ok: false, reason: 'format' });
  assert.deepEqual(await check(new Uint8Array([1, 2, 3])), { ok: false, reason: 'format' });
  assert.deepEqual(await check(as(5), { publicKey: 'not a key', signCount: 0 }), { ok: false, reason: 'format' });
});

/* ---- The client data: one contract with the app ----------------------------------------------- */

test('client data hashes match the app (ProvisumTests/WalletAppAttestTests.swift has the same vectors)', async () => {
  const challenge = 'AQAAAABpAAAAESIzRFVmd4iZqrvM3e7_ABEiM0RVZneImaq7zN3u_w8';
  const body = fs.readFileSync(path.join(__dirname, 'wallet-pass-request.fixture.json'));
  assert.equal(Buffer.from(await A.attestationClientDataHash(challenge)).toString('hex'),
    '7872b2acf0ef16b0a079db6028b073e2f3953a8cad1e4a8991c8f97c3c27d6c2');
  assert.equal(Buffer.from(await A.assertionClientDataHash(challenge, new Uint8Array(body))).toString('hex'),
    'd9aedc6ae59b214b8a129e9871c178ea7dbbc13b0e111eab0acdb9e3e233f8a3');
});

/* ---- The readers ------------------------------------------------------------------------------ */

test('DER: lengths short and long, children, and refusals for anything out of bounds', () => {
  const long = B.tlv(0x04, Buffer.alloc(300, 7));
  const t = D.readTlv(new Uint8Array(long));
  assert.equal(t.tag, 0x04);
  assert.equal(t.value.length, 300);
  assert.equal(t.end, long.length);
  const s = D.readTlv(new Uint8Array(B.seq(B.tlv(0x02, [1]), B.tlv(0x05))));
  assert.deepEqual(D.readChildren(s).map((c) => c.tag), [0x02, 0x05]);
  for (const bad of [[], [0x30], [0x30, 0x05, 1], [0x30, 0x80, 0, 0], [0x1f, 0x01, 0], [0x04, 0x85, 1, 1, 1, 1, 1]]) {
    assert.throws(() => D.readTlv(new Uint8Array(bad)), D.DerError, JSON.stringify(bad));
  }
  assert.throws(() => D.readChildren(D.readTlv(new Uint8Array([0x30, 0x03, 0x02, 0x05, 0x01]))), D.DerError);
});

test('DER: object identifiers and times', () => {
  for (const id of ['1.2.840.10045.4.3.2', '1.3.132.0.34', '1.2.840.113635.100.8.2', '2.5.29.19']) {
    assert.equal(D.oidString(D.readTlv(new Uint8Array(B.oid(id))).value), id);
  }
  const time = (tag, s) => D.readTime(D.readTlv(new Uint8Array(B.tlv(tag, Buffer.from(s)))));
  assert.equal(time(0x17, '240206210856Z').toISOString(), '2024-02-06T21:08:56.000Z');
  assert.equal(time(0x17, '491231235959Z').getUTCFullYear(), 2049);
  assert.equal(time(0x17, '500101000000Z').getUTCFullYear(), 1950);
  assert.equal(time(0x18, '20450315000000Z').toISOString(), '2045-03-15T00:00:00.000Z');
  for (const bad of ['2402062108Z', '240206210856', '24020621085aZ', '241306210856Z']) {
    assert.throws(() => time(0x17, bad), D.DerError, bad);
  }
});

test('DER: an ECDSA signature becomes r ‖ s, each padded to the curve size', () => {
  const sig = B.seq(B.tlv(0x02, [0x00, 0x80, 1]), B.tlv(0x02, [5]));
  const raw = D.ecdsaSignatureToRaw(new Uint8Array(sig), 32);
  assert.equal(raw.length, 64);
  assert.equal(raw[30], 0x80);
  assert.equal(raw[31], 1);
  assert.equal(raw[63], 5);
  assert.throws(() => D.ecdsaSignatureToRaw(new Uint8Array(B.seq(B.tlv(0x02, Buffer.alloc(33, 1)), B.tlv(0x02, [1]))), 32), D.DerError);
  assert.throws(() => D.ecdsaSignatureToRaw(new Uint8Array(B.seq(B.tlv(0x02, [1]))), 32), D.DerError);
});

test('CBOR: every type an attestation uses, and refusals for the rest', () => {
  const round = (v) => C.decodeCbor(new Uint8Array(B.cbor(v)));
  for (const n of [0, 23, 24, 255, 256, 65535, 65536, 4294967295]) assert.equal(round(n), n);
  assert.equal(round(-1), -1);
  assert.equal(round(-7), -7);
  assert.deepEqual(round(new Uint8Array([1, 2, 3])), new Uint8Array([1, 2, 3]));
  assert.equal(round('apple-appattest'), 'apple-appattest');
  assert.deepEqual(round([1, 'a']), [1, 'a']);
  const map = round(new Map([[1, 2], ['x5c', [new Uint8Array([9])]]]));
  assert.ok(map instanceof Map);
  assert.equal(map.get(1), 2);
  assert.deepEqual(map.get('x5c'), [new Uint8Array([9])]);
  assert.equal(C.decodeCbor(new Uint8Array([0xf5])), true);
  assert.equal(C.decodeCbor(new Uint8Array([0xf4])), false);
  assert.equal(C.decodeCbor(new Uint8Array([0xf6])), null);
  assert.equal(C.decodeCbor(new Uint8Array([0x1b, 0, 0, 0, 1, 0, 0, 0, 0])), 4294967296);
  const deep = new Uint8Array(40).fill(0x81);
  for (const bad of [[], [0x5f], [0x9f, 0xff], [0x42, 1], [0x01, 0x02], [0x63, 0xff, 0xfe, 0xfd], [0x1b, 0xff, 0, 0, 0, 0, 0, 0, 0],
                     [0xc0, 0x01], [0xf7], [0xf9, 0, 0], [0xa1, 0x01], [0x1c], deep]) {
    assert.throws(() => C.decodeCbor(new Uint8Array(bad)), C.CborError, JSON.stringify(bad));
  }
});

/* ---- The challenge ----------------------------------------------------------------------------- */

test('challenges: made by the server, good for five minutes, refused if touched', async () => {
  const salt = 'a long random salt';
  const random = new Uint8Array(16).fill(3);
  const c = await H.issueChallenge(salt, NOW, random);
  assert.match(c, /^[A-Za-z0-9_-]{55}$/);
  assert.equal(await H.checkChallenge(salt, c, NOW), true);
  assert.equal(await H.checkChallenge(salt, c, new Date(NOW.getTime() + 299_000)), true);
  assert.equal(await H.checkChallenge(salt, c, new Date(NOW.getTime() + 301_000)), false);
  assert.equal(await H.checkChallenge(salt, c, new Date(NOW.getTime() - 60_000)), false, 'issued in the future');
  assert.equal(await H.checkChallenge('another salt', c, NOW), false);
  const flipped = c.slice(0, 20) + (c[20] === 'A' ? 'B' : 'A') + c.slice(21);
  assert.equal(await H.checkChallenge(salt, flipped, NOW), false);
  for (const bad of ['', 'short', c + 'A', c.slice(0, 54) + '=', null, 42]) assert.equal(await H.checkChallenge(salt, bad, NOW), false);
  assert.notEqual(await H.issueChallenge(salt, NOW, new Uint8Array(16).fill(4)), c);
});
