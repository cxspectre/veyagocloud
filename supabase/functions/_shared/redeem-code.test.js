/* Tests for the redeem code's format and check character, its hashes and the signed token
   (_shared/redeem-code.ts), against the vectors the app's RedeemCodeTests holds too: the 20 codes
   below were made by the app's RedeemCode.swift, and the two tokens are signed with RFC 8032's
   published TEST 1 key (never a real one), so the app checks the very same strings. Change both
   suites together. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { loadTs } = require('./test-support/load-ts.js');

let R;
test.before(async () => {
  R = await loadTs('_shared/redeem-code.ts');
});

/* Made by RedeemCode.swift (a fixed test generator, not real codes). Mirrored in ProvisumTests/RedeemCodeTests.swift. */
const VECTORS = [
  'ZXX1EZW1V4BA', 'JYKMBN9B72W9', '4X8SENMFNJ77', '5FZBK6ET1TEV', 'EEABEHZ77VJB',
  'Z5BXRZ3DEKXS', 'ZC6T5800YM91', 'AM2XYS760HA2', '8B9YM17KMZZ6', '5FK138G5T86C',
  'YE40QA2HJAFY', 'CWNTQ7WN6KY3', '906GKTXSRTT4', '10ZEJVJRSHQJ', 'S88SNPYPWFYQ',
  'VYXD2ZVDGZNY', 'ESQ52QNH2E6G', '3RGVJTP5RM61', 'K4M415VG19H4', '1TRGK7CSJS15',
];

/* RFC 8032 section 7.1, TEST 1. Public test data, signed deterministically. */
const RFC_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PKCS8 = Buffer.from('302e020100300506032b657004220420' + RFC_SEED, 'hex').toString('base64');
const YEAR_TOKEN = 'eyJ2IjoxLCJpZCI6IjNmMmI4YzFlLTVkNGEtNGI2Zi05ZTJkLTdhMWMwYjlkOGU2ZiIsInBsYW4iOiJ5ZWFyIiwiaWF0IjoxNzkwMDAwMDAwLCJkYXlzIjozNjV9'
  + '.3mXsDSt0HfrX7IFZXiTBxOwPjue5rkuO9wpDjxM0tfeTmey_IFvyTCANRrRBWkuKIHU6CLGQEvYwm6d-qS5UAw';
const LIFETIME_TOKEN = 'eyJ2IjoxLCJpZCI6IjBiN2UzYzJhLTFkNGYtNGE4ZS1iNmM1LTlmMmUxZDBjM2I0YSIsInBsYW4iOiJsaWZldGltZSIsImlhdCI6MTc5MDAwMDAwMCwiZGF5cyI6MH0'
  + '.g0wrcf5sOsw-7-kjNpee17omtf9V71ayvTGgOAQHttUFPifOpBBYOop7w8yteUkL1u8gNIdFmp_fLItismXuDg';

test('the weights are alpha^1..alpha^11 in GF(32), as in the app', () => {
  assert.deepEqual(R.WEIGHTS, [2, 4, 8, 16, 5, 10, 20, 13, 26, 17, 7]);
  assert.equal(R.multiply(0, 31), 0);
  assert.equal(R.multiply(1, 31), 31);
  assert.equal(R.multiply(16, 2), 5, 'x^5 = x^2 + 1');
});

test('every shared vector is a valid code, and reads back however it is written', () => {
  for (const code of VECTORS) {
    assert.ok(R.hasValidCheck(code), code);
    assert.equal(R.checkCharacter(code.slice(0, 11)), code[11], code);
    assert.equal(R.canonical(R.formatted(code)), code);
    assert.equal(R.canonical(code.toLowerCase()), code);
    assert.equal(R.canonical(' pv ' + code.slice(0, 4) + ' ' + code.slice(4, 8) + '–' + code.slice(8) + ' '), code);
  }
  assert.equal(R.formatted('ZXX1EZW1V4BA'), 'PV-ZXX1-EZW1-V4BA');
});

test('look-alike letters read as their digits, and nothing else unreadable is accepted', () => {
  assert.equal(R.canonical('zxxiezwlv4ba'), 'ZXX1EZW1V4BA', 'I and L read as 1');
  assert.equal(R.canonical('ZC6T58ooYM9l'), 'ZC6T5800YM91', 'O reads as 0');
  assert.deepEqual(R.validate('ABCU'), { kind: 'unreadable' }, 'U is not in the alphabet');
  assert.deepEqual(R.validate('ZXX1EZW1V4B!'), { kind: 'unreadable' });
  assert.deepEqual(R.validate('ZXX1EZW1V4BÄ'), { kind: 'unreadable' });
  assert.deepEqual(R.validate(''), { kind: 'empty' });
  assert.deepEqual(R.validate('PV-'), { kind: 'incomplete' }, 'a lone prefix is two characters of a code so far');
  assert.deepEqual(R.validate('ZXX1EZW1V4'), { kind: 'incomplete' });
  assert.deepEqual(R.validate('ZXX1EZW1V4BAX'), { kind: 'unreadable' }, 'thirteen characters is too many');
  assert.equal(R.canonical(42), null);
  assert.equal(R.canonical('Z'.repeat(65)), null, 'longer than any pasted code');
});

test('every single wrong character and every swap of two different characters is caught', () => {
  for (const code of VECTORS) {
    for (let i = 0; i < 12; i++) {
      for (const c of R.ALPHABET) {
        if (c === code[i]) continue;
        const typo = code.slice(0, i) + c + code.slice(i + 1);
        assert.deepEqual(R.validate(typo), { kind: 'checkFailed' }, typo);
      }
      for (let j = i + 1; j < 12; j++) {
        if (code[i] === code[j]) continue;
        const chars = code.split('');
        [chars[i], chars[j]] = [chars[j], chars[i]];
        assert.equal(R.hasValidCheck(chars.join('')), false, chars.join(''));
      }
    }
  }
});

test('a code made from random bytes always carries its check character', () => {
  for (let i = 0; i < 500; i++) {
    const code = R.codeFromBytes(crypto.randomBytes(11));
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{12}$/);
    assert.ok(R.hasValidCheck(code));
  }
  assert.throws(() => R.codeFromBytes(new Uint8Array(10)));
});

test('the pepper is 64 hex characters; the code hash is HMAC-SHA-256 of the canonical code', async () => {
  const pepperHex = 'ab'.repeat(32);
  assert.equal(R.pepperBytes('nope'), null);
  assert.equal(R.pepperBytes(undefined), null);
  assert.equal(R.pepperBytes('ab'.repeat(31)), null);
  const pepper = R.pepperBytes(pepperHex + '\n');
  assert.equal(pepper.length, 32);
  const expected = crypto.createHmac('sha256', Buffer.from(pepperHex, 'hex')).update('ZXX1EZW1V4BA').digest('hex');
  assert.equal(R.hex(await R.codeHash(pepper, 'ZXX1EZW1V4BA')), expected);
  assert.equal(R.bytea(new Uint8Array([0, 15, 255])), '\\x000fff');
  const a = R.hex(await R.callerHash(pepper, '203.0.113.7'));
  const b = R.hex(await R.callerHash(pepper, '203.0.113.8'));
  assert.equal(a.length, 64);
  assert.notEqual(a, b);
  assert.notEqual(a, R.hex(await R.codeHash(pepper, '203.0.113.7')), 'a caller hash is keyed apart from code hashes');
});

test('the token: fixed key order, base64url without padding, Ed25519 over the payload bytes', async () => {
  const key = await R.importSigningKey(RFC_PKCS8);
  const payload = R.tokenPayload('3F2B8C1E-5D4A-4B6F-9E2D-7A1C0B9D8E6F', 'year', 1790000000, 365);
  assert.equal(payload, '{"v":1,"id":"3f2b8c1e-5d4a-4b6f-9e2d-7a1c0b9d8e6f","plan":"year","iat":1790000000,"days":365}');
  assert.equal(await R.signedToken(key, payload), YEAR_TOKEN, 'the vector the app verifies');
  const life = R.tokenPayload('0b7e3c2a-1d4f-4a8e-b6c5-9f2e1d0c3b4a', 'lifetime', 1790000000, 0);
  assert.equal(await R.signedToken(key, life), LIFETIME_TOKEN);
  const [body, signature] = YEAR_TOKEN.split('.');
  assert.ok(!/[=+/]/.test(YEAR_TOKEN));
  const publicKey = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(RFC_PKCS8, 'base64'), format: 'der', type: 'pkcs8' }));
  assert.ok(crypto.verify(null, Buffer.from(body, 'base64url'), publicKey, Buffer.from(signature, 'base64url')));
});

test('a payload the app would refuse is never signed', () => {
  const id = '3f2b8c1e-5d4a-4b6f-9e2d-7a1c0b9d8e6f';
  assert.throws(() => R.tokenPayload('not-a-uuid', 'year', 1790000000, 365), /uuid/);
  assert.throws(() => R.tokenPayload(id, 'week', 1790000000, 7), /plan/);
  assert.throws(() => R.tokenPayload(id, 'month', 1790000000, 0), /days/);
  assert.throws(() => R.tokenPayload(id, 'month', 1790000000, 3661), /days/);
  assert.throws(() => R.tokenPayload(id, 'lifetime', 1790000000, 30), /days/);
  assert.throws(() => R.tokenPayload(id, 'year', 1.5, 365), /iat/);
});

test('a signing key that is not base64 PKCS #8 Ed25519 is refused before anything is signed', async () => {
  await assert.rejects(R.importSigningKey(undefined));
  await assert.rejects(R.importSigningKey('not base64!'));
  const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'der' });
  await assert.rejects(R.importSigningKey(p256.toString('base64')));
});
