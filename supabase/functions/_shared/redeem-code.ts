/* Provisum redeem codes: the code's format and check character, its HMAC, and the signed token.
 *
 * A word-for-word port of the app's RedeemCode.swift (Provisum/Features/Redeem/RedeemCode.swift), so
 * the function refuses exactly what the app's field refuses. The shared vectors in
 * redeem-code.test.js and the app's RedeemCodeTests keep the two in step: change both together.
 *
 *   PV-XXXX-XXXX-XXXX   12 Crockford base32 characters (0-9, A-Z without I L O U) after "PV".
 *                       The 12th is a check character over the first 11: each character's value
 *                       (0-31) is an element of GF(32) (x^5 + x^2 + 1), and
 *                       check = XOR over i of alpha^(i+1) * value[i], alpha = x. Every single
 *                       wrong character and every swap of two characters is caught.
 *   Input               any case; spaces, dashes and dots ignored; I and L read as 1, O as 0; a
 *                       leading "PV" dropped when 14 characters were given.
 *   Hash                HMAC-SHA-256(pepper, the 12 canonical characters), the pepper being the
 *                       32 bytes of REDEEM_CODE_PEPPER (64 hex characters). Only the hash is
 *                       stored; the plaintext exists only in the minting tool's output.
 *   Token               base64url(payload) "." base64url(Ed25519 signature over the payload bytes),
 *                       payload {"v":1,"id":"<uuid>","plan":"month|year|lifetime","iat":<s>,"days":<n>}.
 *
 * Pure (Web Crypto only), no npm and no remote imports; tested with node --test.
 */

export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PREFIX = 'PV';
export const LENGTH = 12;
export const BODY_LENGTH = 11;
/* The longest code text the function reads (a pasted code with spaces); anything longer is refused. */
export const MAX_INPUT = 64;

export type Plan = 'month' | 'year' | 'lifetime';
export type Validation =
  | { kind: 'empty' }
  | { kind: 'incomplete' }
  | { kind: 'unreadable' }
  | { kind: 'checkFailed' }
  | { kind: 'valid'; code: string };

const encoder = new TextEncoder();

/** Multiplication in GF(32) modulo x^5 + x^2 + 1. */
export function multiply(lhs: number, rhs: number): number {
  let a = lhs & 0x1f;
  let b = rhs & 0x1f;
  let product = 0;
  while (b !== 0) {
    if (b & 1) product ^= a;
    b >>= 1;
    a <<= 1;
    if (a & 0x20) a ^= 0x25;
  }
  return product & 0x1f;
}

/** alpha^(i+1) for i = 0..10: [2, 4, 8, 16, 5, 10, 20, 13, 26, 17, 7]. */
export const WEIGHTS: number[] = (() => {
  const weights: number[] = [];
  let power = 1;
  for (let i = 0; i < BODY_LENGTH; i++) {
    power = multiply(power, 2);
    weights.push(power);
  }
  return weights;
})();

export function checkCharacter(body: string): string | null {
  if (body.length !== BODY_LENGTH) return null;
  let sum = 0;
  for (let i = 0; i < BODY_LENGTH; i++) {
    const value = ALPHABET.indexOf(body[i]);
    if (value < 0) return null;
    sum ^= multiply(WEIGHTS[i], value);
  }
  return ALPHABET[sum];
}

export function hasValidCheck(code: string): boolean {
  return code.length === LENGTH && checkCharacter(code.slice(0, BODY_LENGTH)) === code[LENGTH - 1];
}

const SEPARATOR = /^[\s\u0085\-_.‐-—−]$/u;

function mapped(character: string): string | null {
  if (character.length !== 1 || character.charCodeAt(0) > 0x7f) return null;
  const upper = character.toUpperCase();
  if (upper === 'I' || upper === 'L') return '1';
  if (upper === 'O') return '0';
  return ALPHABET.includes(upper) ? upper : null;
}

/** `input` with separators gone and look-alikes mapped, upper case; null if a character can't be in a code. */
export function readableCharacters(input: string): string[] | null {
  const out: string[] = [];
  for (const character of input) {
    if (SEPARATOR.test(character)) continue;
    const m = mapped(character);
    if (m === null) return null;
    out.push(m);
  }
  return out;
}

function withoutPrefix(characters: string[]): string[] {
  if (characters.length > LENGTH && characters[0] === PREFIX[0] && characters[1] === PREFIX[1]) {
    return characters.slice(PREFIX.length);
  }
  return characters;
}

export function validate(input: string): Validation {
  const characters = readableCharacters(input);
  if (characters === null) return { kind: 'unreadable' };
  const body = withoutPrefix(characters);
  if (body.length === 0) return { kind: 'empty' };
  if (body.length < LENGTH) return { kind: 'incomplete' };
  if (body.length > LENGTH) return { kind: 'unreadable' };
  const code = body.join('');
  return hasValidCheck(code) ? { kind: 'valid', code } : { kind: 'checkFailed' };
}

/** The 12 canonical characters of a whole, correct code, or null. */
export function canonical(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT) return null;
  const result = validate(input);
  return result.kind === 'valid' ? result.code : null;
}

/** "PV-ABCD-EFGH-JKMN". */
export function formatted(code: string): string {
  return PREFIX + '-' + code.slice(0, 4) + '-' + code.slice(4, 8) + '-' + code.slice(8, 12);
}

/** A whole code from 11 random bytes (each & 31: 32 divides 256, so it is uniform). */
export function codeFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== BODY_LENGTH) throw new Error('a code needs 11 random bytes');
  const body = Array.from(bytes, (b) => ALPHABET[b & 0x1f]).join('');
  return body + checkCharacter(body);
}

// ── Pepper, HMAC, bytea ───────────────────────────────────────────────────────────────────────────

/** REDEEM_CODE_PEPPER: exactly 64 hex characters (a trailing newline is tolerated). */
export function pepperBytes(text: string | undefined): Uint8Array | null {
  const hex = (text ?? '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function hmac(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, message));
}

/** What redeem_codes.code_hash holds for a canonical code. */
export function codeHash(pepper: Uint8Array, code: string): Promise<Uint8Array> {
  return hmac(pepper, encoder.encode(code));
}

/** A caller's quota key (an IP, an IPv6 /64, /56 or /48), as the attempts tables hold it: HMAC under a
    key derived from the pepper with its own label, so it is never the pepper itself and can't be
    reversed without it. */
export async function callerHash(pepper: Uint8Array, quotaKey: string): Promise<Uint8Array> {
  const derived = await hmac(pepper, encoder.encode('redeem-code caller hash v1'));
  return hmac(derived, encoder.encode(quotaKey));
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A bytea argument for PostgREST: Postgres reads the text "\x…" as bytes. */
export function bytea(bytes: Uint8Array): string {
  return '\\x' + hex(bytes);
}

// ── The token ─────────────────────────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_DAYS = 3660;

/** The payload's exact text, keys in the app's order. Refuses anything the app would refuse. */
export function tokenPayload(id: string, plan: Plan, iat: number, days: number): string {
  const lower = String(id).toLowerCase();
  if (!UUID_RE.test(lower)) throw new Error('token id is not a uuid');
  if (plan !== 'month' && plan !== 'year' && plan !== 'lifetime') throw new Error('token plan is unknown');
  if (!Number.isSafeInteger(iat) || iat < 0) throw new Error('token iat is not whole seconds');
  const fits = plan === 'lifetime' ? days === 0 : Number.isInteger(days) && days >= 1 && days <= MAX_DAYS;
  if (!fits) throw new Error('token days do not fit the plan');
  return JSON.stringify({ v: 1, id: lower, plan, iat, days });
}

export function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** REDEEM_SIGNING_KEY: an Ed25519 private key, PKCS #8 DER, base64 (openssl genpkey -algorithm ed25519). */
export async function importSigningKey(pkcs8Base64: string | undefined): Promise<CryptoKey> {
  const text = (pkcs8Base64 ?? '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new Error('signing key is not base64');
  const bin = atob(text);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
}

/** The whole token for a payload, signed with `key`. */
export async function signedToken(key: CryptoKey, payload: string): Promise<string> {
  const bytes = encoder.encode(payload);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, bytes));
  return base64Url(bytes) + '.' + base64Url(signature);
}
