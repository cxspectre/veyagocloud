/* How wallet-pass answers a request. index.ts only wires in the real database, signer and clock;
 * everything that decides an answer is here, where node --test can drive it with fakes
 * (wallet-pass-flow.test.js).
 *
 *   POST …/wallet-pass/challenge  a fresh App Attest challenge (stateless: writes nothing)
 *   POST …/wallet-pass/attest     { keyId, attestation, challenge }: registers the app's key once
 *   POST …/wallet-pass            the card (JSON); the signed .pkpass back
 *
 * Accounting, in this order, so one client cannot use up everyone's passes:
 *   1. every well-formed attempt counts against its caller's hourly limits (the IP, or the IPv6
 *      /64, and also its /56 and /48: a routed block is one caller, `quotaKeys`);
 *   2. App Attest checks the proof; a key counts its passes per day (0073), and when
 *      WALLET_REQUIRE_ATTEST is on, what no genuine app sent is refused;
 *   3. only then does the request take a place under the global hourly ceiling, which therefore
 *      counts signed passes, never refusals (0071). A request without valid proof can take only
 *      a share of it (0073), so unattested traffic never starves the app, switch on or off.
 * App Attest refuses nothing while the switch is off: the outcome is logged (never with a key id
 * or anything from the card), so the owner can see real devices pass before switching it on.
 */

import { parseCardRequest, type CardRequest } from './wallet-pass.ts';
import { assertionClientDataHash, attestationClientDataHash, base64ToBytes, verifyAssertion,
         verifyAttestation } from './app-attest.ts';
import { checkChallenge, issueChallenge } from './app-attest-challenge.ts';
import { clientIp, quotaKeys } from './wallet-pass-quota.ts';
import type { Rpc } from './wallet-pass-db.ts';

export interface FlowConfig {
  salt: string;              // WALLET_IP_SALT
  requireAttest: boolean;    // WALLET_REQUIRE_ATTEST
  allowDevelopment: boolean; // WALLET_ATTEST_ALLOW_DEVELOPMENT (Xcode builds; never in production)
  appId: string;             // "<team id>.app.veyago.Provisum"
  rootPem?: string;          // tests only: a throwaway root instead of Apple's
}

export interface FlowDeps {
  config: FlowConfig;
  rpc: Rpc;
  signPass(card: CardRequest): Promise<Uint8Array>;
  now(): Date;
  random(length: number): Uint8Array;
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

const MAX_BODY_BYTES = 16 * 1024;
const KEY_ID_RE = /^[A-Za-z0-9+/]{43}=$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ASSERTION_CHARS = 2048;
const MAX_ATTESTATION_CHARS = 12 * 1024;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const rateLimited = () => json({ ok: false, error: 'rate-limited' }, 429);

/* Base64 the regex allows can still be an impossible length, which atob throws on. */
function decoded(b64: string): Uint8Array | null {
  try {
    return base64ToBytes(b64);
  } catch {
    return null;
  }
}

/* Read the body ourselves so an oversized one is refused before parsing. */
async function readBody(req: Request): Promise<{ raw: Uint8Array; value: unknown } | Response> {
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too-large' }, 413);
  try {
    return { raw, value: JSON.parse(new TextDecoder().decode(raw)) };
  } catch {
    return json({ ok: false, error: 'Unreadable request.' }, 400);
  }
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* Counts this attempt for its caller at every level (only salted hashes are stored); false once
   any level is over its hourly limit. Refused attempts count too, at every level, so hammering
   cannot reset its own window. */
async function noteAttempt(req: Request, deps: FlowDeps): Promise<boolean> {
  let allowed = true;
  for (const { key, limit } of quotaKeys(clientIp(req.headers))) {
    const ipHash = await sha256Hex(key + '|' + deps.config.salt);
    if ((await deps.rpc('note_wallet_pass_attempt', { p_ip_hash: ipHash, p_max_ip: limit })) !== true) allowed = false;
  }
  return allowed;
}

interface StoredKey {
  public_key: string;
  environment: string;
  sign_count: number | string;
}

/* What the request's App Attest headers prove: 'ok', 'absent', 'unknown-key' (the app should
   attest again), 'limited' (a genuine key past its passes for the day), 'error' (the database
   failed) or 'invalid:<the check that failed>'. */
async function proofOutcome(headers: Headers, body: Uint8Array, deps: FlowDeps): Promise<string> {
  const keyId = headers.get('x-attest-key-id');
  const challenge = headers.get('x-attest-challenge');
  const assertion = headers.get('x-attest-assertion');
  if (!keyId && !challenge && !assertion) return 'absent';
  if (!keyId || !challenge || !assertion || !KEY_ID_RE.test(keyId) || assertion.length > MAX_ASSERTION_CHARS ||
      !BASE64_RE.test(assertion)) {
    return 'invalid:headers';
  }
  const { config } = deps;
  if (!(await checkChallenge(config.salt, challenge, deps.now()))) return 'invalid:challenge';
  let rows: unknown;
  try {
    rows = await deps.rpc('wallet_pass_attest_key', { p_key_id: keyId });
  } catch {
    return 'error';
  }
  const key = Array.isArray(rows) ? (rows[0] as StoredKey | undefined) : undefined;
  if (!key) return 'unknown-key';
  if (key.environment === 'development' && !config.allowDevelopment) return 'invalid:environment';
  const assertionBytes = decoded(assertion);
  if (!assertionBytes) return 'invalid:format';
  const result = await verifyAssertion(assertionBytes, await assertionClientDataHash(challenge, body),
                                       { publicKey: key.public_key, signCount: Number(key.sign_count) },
                                       { appId: config.appId });
  if (!result.ok) return 'invalid:' + result.reason;
  try {
    /* Compare-and-set in the database: of two requests with the same count, only one wins; a key
       past its passes for the day is turned away without using up its assertion (0073). */
    const used = await deps.rpc('use_wallet_pass_attest_key', { p_key_id: keyId, p_counter: result.counter });
    if (used === 'ok') return 'ok';
    if (used === 'limit') return 'limited';
    return used === 'unknown' ? 'unknown-key' : 'invalid:counter';
  } catch {
    return 'error';
  }
}

const REFUSAL: Record<string, string> = { absent: 'attest-required', 'unknown-key': 'attest-unknown-key' };

async function sign(req: Request, deps: FlowDeps): Promise<Response> {
  const body = await readBody(req);
  if (body instanceof Response) return body;
  const parsed = parseCardRequest(body.value);
  if (!parsed.ok) return json({ ok: false, error: parsed.error, field: parsed.field }, 400);
  if (!(await noteAttempt(req, deps))) return rateLimited();

  const outcome = await proofOutcome(req.headers, body.raw, deps);
  if (deps.config.requireAttest && outcome !== 'ok') {
    deps.log('warn', 'wallet-pass: refused, attestation ' + outcome);
    if (outcome === 'error') return json({ ok: false, error: 'server' }, 500);
    if (outcome === 'limited') return rateLimited();
    return json({ ok: false, error: REFUSAL[outcome] ?? 'attest-invalid' }, 403);
  }
  deps.log('info', 'wallet-pass: attestation ' + outcome);

  /* Only a proven request may use the whole ceiling; the rest share a part of it (0073). */
  if ((await deps.rpc('take_wallet_pass_place', { p_attested: outcome === 'ok' })) !== true) return rateLimited();
  let pkpass: Uint8Array;
  try {
    pkpass = await deps.signPass(parsed.value);
  } catch (err) {
    /* The message of a signing failure never contains card text, but log only its name to be
       certain nothing personal reaches the logs. */
    deps.log('error', 'wallet-pass: could not build the pass: ' + (err as Error).name);
    return json({ ok: false, error: 'server' }, 500);
  }
  return new Response(pkpass, {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.apple.pkpass', 'Cache-Control': 'no-store' },
  });
}

async function attest(req: Request, deps: FlowDeps): Promise<Response> {
  const body = await readBody(req);
  if (body instanceof Response) return body;
  const b = (body.value && typeof body.value === 'object' ? body.value : {}) as Record<string, unknown>;
  const { keyId, attestation, challenge } = b;
  const attestationBytes = typeof attestation === 'string' && attestation.length <= MAX_ATTESTATION_CHARS &&
    BASE64_RE.test(attestation) ? decoded(attestation) : null;
  if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId) || !attestationBytes || typeof challenge !== 'string') {
    return json({ ok: false, error: 'Unreadable request.' }, 400);
  }
  if (!(await noteAttempt(req, deps))) return rateLimited();
  const refuse = (reason: string) => {
    deps.log('warn', 'wallet-pass: attest refused: ' + reason);
    return json({ ok: false, error: 'attest-invalid' }, 403);
  };
  const { config } = deps;
  if (!(await checkChallenge(config.salt, challenge, deps.now()))) return refuse('challenge');
  const result = await verifyAttestation(attestationBytes, keyId, await attestationClientDataHash(challenge), {
    appId: config.appId, allowDevelopment: config.allowDevelopment, now: deps.now(), rootPem: config.rootPem,
  });
  if (!result.ok) return refuse(result.reason);
  const stored = await deps.rpc('register_wallet_pass_attest_key', {
    p_key_id: result.key.keyId, p_public_key: result.key.publicKey, p_environment: result.key.environment,
  });
  if (stored !== true) return refuse('key-taken');
  deps.log('info', 'wallet-pass: attest ok');
  return json({ ok: true }, 200);
}

async function challenge(deps: FlowDeps): Promise<Response> {
  return json({ ok: true, challenge: await issueChallenge(deps.config.salt, deps.now(), deps.random(16)) }, 200);
}

/** The whole function: method and Origin checks, then the route. */
export async function handleWalletPass(req: Request, deps: FlowDeps): Promise<Response> {
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  /* Meant for the app, not web pages: every browser sends Origin on a cross-origin POST. */
  if (req.headers.get('origin')) return json({ ok: false, error: 'forbidden' }, 403);
  const route = new URL(req.url).pathname.split('/').filter(Boolean).pop();
  try {
    if (route === 'challenge') return await challenge(deps);
    if (route === 'attest') return await attest(req, deps);
    return await sign(req, deps);
  } catch (err) {
    /* Our database errors say only which call failed and its status; anything else, its name. */
    const message = err instanceof Error && /^rpc [a-z_]+ failed: \d+$/.test(err.message) ? err.message : (err as Error).name;
    deps.log('error', 'wallet-pass: request failed: ' + message);
    return json({ ok: false, error: 'server' }, 500);
  }
}
