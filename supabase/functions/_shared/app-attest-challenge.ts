/* The server's App Attest challenge: proof that an attestation or assertion was made just now,
 * for this server, so one recorded on another day cannot be sent again.
 *
 * Stateless, so asking for one writes nothing anywhere: 41 bytes, base64url (55 characters):
 *   version (1) ‖ issued at, seconds (8) ‖ random (16) ‖ HMAC-SHA-256 of those 25, first 16 bytes
 * The MAC key is derived from WALLET_IP_SALT with its own label, so it is never the salt itself and
 * needs no secret of its own. A challenge is good for five minutes. It can be used more than once
 * inside them; replay is stopped by the assertion counter, which must rise on every request.
 *
 * Pure (Web Crypto), no imports; tested with node --test (app-attest.test.js).
 */

const VERSION = 1;
const LIFETIME_SECONDS = 300;
const SKEW_SECONDS = 30;
const LENGTH = 41;
const SIGNED = 25;

const encoder = new TextEncoder();

async function macKey(salt: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', base, encoder.encode('wallet-pass app attest challenge v1'));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function mac(salt: string, signed: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await macKey(salt), signed)).subarray(0, 16);
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A new challenge, issued at `now`, from 16 random bytes. */
export async function issueChallenge(salt: string, now: Date, random: Uint8Array): Promise<string> {
  if (random.length !== 16) throw new Error('a challenge needs 16 random bytes');
  const out = new Uint8Array(LENGTH);
  const view = new DataView(out.buffer);
  out[0] = VERSION;
  view.setBigUint64(1, BigInt(Math.floor(now.getTime() / 1000)));
  out.set(random, 9);
  out.set(await mac(salt, out.subarray(0, SIGNED)), SIGNED);
  return toBase64Url(out);
}

/** Whether `challenge` is one this server issued in the last five minutes. */
export async function checkChallenge(salt: string, challenge: unknown, now: Date): Promise<boolean> {
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{55}$/.test(challenge)) return false;
  const bytes = fromBase64Url(challenge);
  if (bytes.length !== LENGTH || bytes[0] !== VERSION) return false;
  const expected = await mac(salt, bytes.subarray(0, SIGNED));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expected[i] ^ bytes[SIGNED + i];
  if (diff !== 0) return false;
  const issued = Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(1));
  const age = Math.floor(now.getTime() / 1000) - issued;
  return age >= -SKEW_SECONDS && age <= LIFETIME_SECONDS;
}
