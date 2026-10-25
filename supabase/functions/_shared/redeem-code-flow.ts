/* How redeem-code answers a request. index.ts only wires in the secrets, the database and the clock;
 * everything that decides an answer is here, where node --test drives it with fakes
 * (redeem-code-flow.test.js). The SQL behind the calls is tested by supabase/tests/34-redeem-codes.sql.
 *
 *   POST …/redeem-code   {"code":"PV-XXXX-XXXX-XXXX"}  →  200 {"ok":true,"token":"…"}
 *
 * Answers: 400 invalid (not a code, wrong check character), 404 not-found (unknown, expired, turned
 * off or not valid yet: one answer, so it never tells which codes exist), 409 used, 429 rate-limited,
 * 503 unavailable (REDEEM_ENABLED=off), 403 forbidden (an Origin header) or attest-* (App Attest
 * required and missing), 405 method, 413 too-large, 500 server.
 *
 * In this order, so a guesser gets nowhere and one client can't block everyone:
 *   1. the code's format and check character are checked here (a typo never reaches the database);
 *   2. the attempt counts against its caller (the IP, or the IPv6 /64, and its /56 and /48, as the
 *      Wallet function counts), and a caller blocked for wrong guesses is refused;
 *   3. App Attest's proof is checked when the request carries one (the Wallet service's challenge and
 *      key table: same app, same project); REDEEM_REQUIRE_ATTEST on refuses requests without it;
 *   4. the lookup takes a place under a global hourly ceiling, of which unattested requests get a share;
 *   5. redeem_code_atomic finds the code by its HMAC and redeems it in one transaction;
 *   6. an unknown code counts as a wrong guess for its address (IPv4, or the IPv6 /64); five in an
 *      hour block that address for an hour.
 *
 * Nothing from the request is logged: not the code, not its hash, not the token, not an IP. Logs say
 * only which step answered. No cookies, no CORS headers: it is for the app, not for web pages.
 */

import { bytea, callerHash, canonical, codeHash, tokenPayload, type Plan } from './redeem-code.ts';
import { assertionClientDataHash, base64ToBytes, verifyAssertion } from './app-attest.ts';
import { checkChallenge } from './app-attest-challenge.ts';
import { clientIp, quotaKeys } from './wallet-pass-quota.ts';
import type { Rpc } from './wallet-pass-db.ts';

/** Attempts an hour per caller level, wrong guesses before an hour's block, and the global ceiling. */
export const REDEEM_LIMITS = {
  /* Generous for one address: a venue's Wi-Fi (press, an event) is one IPv4 behind NAT, typos never
     reach the server, and wrong guesses have their own, much smaller, limit. */
  address: 30,
  block56: 60,
  block48: 120,
  wrongGuesses: 5,
  globalLookups: 3000,
  unattestedLookups: 1000,
} as const;

export interface AttestConfig {
  salt: string;              // WALLET_IP_SALT: the Wallet service's challenge key (same project)
  appId: string;             // "<team id>.app.veyago.Provisum"
  allowDevelopment: boolean; // WALLET_ATTEST_ALLOW_DEVELOPMENT
}

export interface RedeemFlowConfig {
  enabled: boolean;          // REDEEM_ENABLED is not "off"
  pepper: Uint8Array;        // REDEEM_CODE_PEPPER, 32 bytes
  requireAttest: boolean;    // REDEEM_REQUIRE_ATTEST
  attest: AttestConfig | null;
}

export interface RedeemFlowDeps {
  config: RedeemFlowConfig;
  rpc: Rpc;
  /** The signed token for a payload (Ed25519 with REDEEM_SIGNING_KEY). */
  signToken(payload: string): Promise<string>;
  now(): Date;
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

const MAX_BODY_BYTES = 1024;
const KEY_ID_RE = /^[A-Za-z0-9+/]{43}=$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ASSERTION_CHARS = 2048;
const OUTCOMES = new Set(['ok', 'unknown', 'expired', 'used', 'disabled']);

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const refusal = (error: string, status: number) => json({ ok: false, error }, status);

/* The code from the body, read ourselves so an oversized body is refused before parsing. */
async function readCode(req: Request): Promise<{ raw: Uint8Array; code: string } | Response> {
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return refusal('too-large', 413);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return refusal('invalid', 400);
  }
  const code = value && typeof value === 'object' ? canonical((value as Record<string, unknown>).code) : null;
  return code ? { raw, code } : refusal('invalid', 400);
}

interface Caller {
  hashes: { hash: Uint8Array; limit: number }[];
}

function levelLimit(key: string): number {
  if (key.endsWith('::/56')) return REDEEM_LIMITS.block56;
  if (key.endsWith('::/48')) return REDEEM_LIMITS.block48;
  return REDEEM_LIMITS.address;
}

async function caller(req: Request, pepper: Uint8Array): Promise<Caller> {
  const hashes: Caller['hashes'] = [];
  for (const { key } of quotaKeys(clientIp(req.headers))) {
    hashes.push({ hash: await callerHash(pepper, key), limit: levelLimit(key) });
  }
  return { hashes };
}

/* Every level counts the attempt (refused ones too); false once any level is over or blocked. */
async function noteAttempt(who: Caller, deps: RedeemFlowDeps): Promise<boolean> {
  let allowed = true;
  for (const { hash, limit } of who.hashes) {
    if ((await deps.rpc('note_redeem_attempt', { p_ip_hash: bytea(hash), p_max_ip: limit })) !== true) allowed = false;
  }
  return allowed;
}

/* An unknown code counts against the address (an IPv4 or an IPv6 /64) only: a /56 or /48 can be a
   carrier's pool shared by many customers, who must not be blocked for one stranger's guesses. Their
   attempts still count at every level (noteAttempt). */
async function noteWrongGuess(who: Caller, deps: RedeemFlowDeps): Promise<void> {
  await deps.rpc('note_redeem_wrong_guess', { p_ip_hash: bytea(who.hashes[0].hash), p_max_wrong: REDEEM_LIMITS.wrongGuesses });
}

interface StoredKey {
  public_key: string;
  environment: string;
  sign_count: number | string;
}

/* What the request's App Attest headers prove: 'ok', 'absent', 'unchecked' (no attest config),
   'unknown-key', 'error' or 'invalid:<check>'. The counter rises through 0072's compare-and-set, so a
   redeem never uses up one of the key's Wallet passes for the day. */
async function proofOutcome(headers: Headers, body: Uint8Array, deps: RedeemFlowDeps): Promise<string> {
  const keyId = headers.get('x-attest-key-id');
  const challenge = headers.get('x-attest-challenge');
  const assertion = headers.get('x-attest-assertion');
  if (!keyId && !challenge && !assertion) return 'absent';
  const attest = deps.config.attest;
  if (!attest) return 'unchecked';
  if (!keyId || !challenge || !assertion || !KEY_ID_RE.test(keyId) || assertion.length > MAX_ASSERTION_CHARS ||
      !BASE64_RE.test(assertion)) {
    return 'invalid:headers';
  }
  if (!(await checkChallenge(attest.salt, challenge, deps.now()))) return 'invalid:challenge';
  let rows: unknown;
  try {
    rows = await deps.rpc('wallet_pass_attest_key', { p_key_id: keyId });
  } catch {
    return 'error';
  }
  const key = Array.isArray(rows) ? (rows[0] as StoredKey | undefined) : undefined;
  if (!key) return 'unknown-key';
  if (key.environment === 'development' && !attest.allowDevelopment) return 'invalid:environment';
  let assertionBytes: Uint8Array;
  try {
    assertionBytes = base64ToBytes(assertion);
  } catch {
    return 'invalid:format';
  }
  const result = await verifyAssertion(assertionBytes, await assertionClientDataHash(challenge, body),
                                       { publicKey: key.public_key, signCount: Number(key.sign_count) },
                                       { appId: attest.appId });
  if (!result.ok) return 'invalid:' + result.reason;
  try {
    const advanced = await deps.rpc('advance_wallet_pass_attest_counter', { p_key_id: keyId, p_counter: result.counter });
    return advanced === true ? 'ok' : 'invalid:counter';
  } catch {
    return 'error';
  }
}

const ATTEST_REFUSAL: Record<string, string> = { absent: 'attest-required', 'unknown-key': 'attest-unknown-key' };

interface Redemption {
  outcome: string;
  token_id: string | null;
  plan: string | null;
  days: number | null;
}

async function redeem(req: Request, deps: RedeemFlowDeps): Promise<Response> {
  const read = await readCode(req);
  if (read instanceof Response) return read;
  const who = await caller(req, deps.config.pepper);
  if (!(await noteAttempt(who, deps))) return refusal('rate-limited', 429);

  const proof = await proofOutcome(req.headers, read.raw, deps);
  if (deps.config.requireAttest && proof !== 'ok') {
    deps.log('warn', 'redeem-code: refused, attestation ' + proof);
    if (proof === 'error') return refusal('server', 500);
    if (proof === 'unchecked') return refusal('unavailable', 503);
    return refusal(ATTEST_REFUSAL[proof] ?? 'attest-invalid', 403);
  }
  deps.log('info', 'redeem-code: attestation ' + proof);

  const place = await deps.rpc('take_redeem_lookup', {
    p_attested: proof === 'ok', p_max_global: REDEEM_LIMITS.globalLookups, p_max_unattested: REDEEM_LIMITS.unattestedLookups,
  });
  if (place !== true) return refusal('rate-limited', 429);

  const rows = await deps.rpc('redeem_code_atomic', {
    p_code_hash: bytea(await codeHash(deps.config.pepper, read.code)),
    p_ip_hash: bytea(who.hashes[0].hash),
  });
  const row = (Array.isArray(rows) ? rows[0] : null) as Redemption | null;
  const outcome = row && OUTCOMES.has(row.outcome) ? row.outcome : 'missing';
  deps.log('info', 'redeem-code: ' + outcome);
  switch (outcome) {
    case 'ok':
      return await grant(row as Redemption, deps);
    case 'unknown':
      await noteWrongGuess(who, deps);
      return refusal('not-found', 404);
    case 'expired':
    case 'disabled':
      return refusal('not-found', 404);
    case 'used':
      return refusal('used', 409);
    default:
      deps.log('error', 'redeem-code: the database answered no outcome');
      return refusal('server', 500);
  }
}

async function grant(row: Redemption, deps: RedeemFlowDeps): Promise<Response> {
  let payload: string;
  try {
    payload = tokenPayload(String(row.token_id), row.plan as Plan, Math.floor(deps.now().getTime() / 1000), Number(row.days ?? 0));
  } catch (err) {
    /* A code row the token can't describe (a plan or days outside the app's rules): a server fault. */
    deps.log('error', 'redeem-code: the redeemed code cannot be a token: ' + (err as Error).message);
    return refusal('server', 500);
  }
  return json({ ok: true, token: await deps.signToken(payload) }, 200);
}

/** The whole function: method, Origin and the switch, then the redemption. */
export async function handleRedeemCode(req: Request, deps: RedeemFlowDeps): Promise<Response> {
  if (req.method !== 'POST') return refusal('method', 405);
  /* Meant for the app, not web pages: every browser sends Origin on a cross-origin POST. */
  if (req.headers.get('origin')) return refusal('forbidden', 403);
  if (!deps.config.enabled) return refusal('unavailable', 503);
  try {
    return await redeem(req, deps);
  } catch (err) {
    /* Our database errors say only which call failed and its status; anything else, its name. */
    const message = err instanceof Error && /^rpc [a-z_]+ failed: \d+$/.test(err.message) ? err.message : (err as Error).name;
    deps.log('error', 'redeem-code: request failed: ' + message);
    return refusal('server', 500);
  }
}
