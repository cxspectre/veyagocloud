/* redeem-code — turns a Provisum redeem code into a signed entitlement the app checks offline.
 *
 * Deploy:  supabase functions deploy redeem-code --project-ref dtbmnrtuhappvxuldxsf --no-verify-jwt
 *          (the Wallet Signing Service project, never the workspace one; README.md beside this file)
 * Secrets: REDEEM_CODE_PEPPER     64 hex characters: the HMAC key for code hashes (and, derived with
 *                                 its own label, for caller hashes). The minting tool holds the same.
 *          REDEEM_SIGNING_KEY     the Ed25519 private key, PKCS #8 DER, base64. The app holds the public
 *                                 half (RedeemConfig.publicKeyBase64).
 *          REDEEM_ENABLED         "off" answers 503 unavailable to every request (the whole feature off).
 *          REDEEM_REQUIRE_ATTEST  "on" refuses requests without valid App Attest proof. Off by default.
 *          From the Wallet service, same project: WALLET_IP_SALT (its challenge key), PASS_TEAM_ID or
 *          WALLET_ATTEST_APP_ID, WALLET_ATTEST_ALLOW_DEVELOPMENT. Without WALLET_IP_SALT, proofs are
 *          not checked (and REDEEM_REQUIRE_ATTEST answers 503).
 *          SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come from Supabase itself.
 * Migration: 0074_redeem_codes.sql (needs 0072 for App Attest keys).
 * Dependencies: none. Web Crypto (HMAC-SHA-256, Ed25519) and plain PostgREST requests.
 *
 * Nothing from a request is logged or stored except: the code's use (redeemed_count, a redemption row
 * with its time), and caller hashes for the limits (a day; on the redemption row, 30 days). Everything
 * that decides an answer is in _shared/redeem-code-flow.ts (tested); this file only wires it up.
 */

import { handleRedeemCode } from '../_shared/redeem-code-flow.ts';
import { importSigningKey, pepperBytes, signedToken } from '../_shared/redeem-code.ts';
import { postgrestRpc } from '../_shared/wallet-pass-db.ts';

const APP_BUNDLE_ID = 'app.veyago.Provisum';

const switchedOn = (name: string) => /^(on|true|1|yes)$/i.test(Deno.env.get(name) ?? '');
const switchedOff = (name: string) => /^(off|false|0|no)$/i.test(Deno.env.get(name) ?? '');

function secret(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error('missing secret ' + name);
  return value;
}

function server(): Response {
  return new Response(JSON.stringify({ ok: false, error: 'server' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/* The signing key is imported once per isolate, and before any code is redeemed: a key that can't be
   read must never let a code be used up without a token. */
let signingKey: Promise<CryptoKey> | null = null;

function key(): Promise<CryptoKey> {
  if (!signingKey) {
    signingKey = importSigningKey(Deno.env.get('REDEEM_SIGNING_KEY')).catch((err) => {
      signingKey = null;
      throw err;
    });
  }
  return signingKey;
}

function attestConfig() {
  const salt = Deno.env.get('WALLET_IP_SALT');
  const team = Deno.env.get('PASS_TEAM_ID');
  const appId = Deno.env.get('WALLET_ATTEST_APP_ID') || (team ? team + '.' + APP_BUNDLE_ID : '');
  if (!salt || !appId) return null;
  return { salt, appId, allowDevelopment: switchedOn('WALLET_ATTEST_ALLOW_DEVELOPMENT') };
}

Deno.serve(async (req: Request) => {
  const enabled = !switchedOff('REDEEM_ENABLED');
  let pepper: Uint8Array = new Uint8Array(0);
  let signer: CryptoKey | null = null;
  let rpc: ReturnType<typeof postgrestRpc> = () => Promise.reject(new Error('not configured'));
  if (enabled) {
    try {
      const read = pepperBytes(Deno.env.get('REDEEM_CODE_PEPPER'));
      if (!read) throw new Error('REDEEM_CODE_PEPPER is not 64 hex characters');
      pepper = read;
      signer = await key();
      rpc = postgrestRpc(fetch, secret('SUPABASE_URL'), secret('SUPABASE_SERVICE_ROLE_KEY'));
    } catch (err) {
      /* Our own messages only: never a secret's value. */
      const message = err instanceof Error && /^(missing secret [A-Z_]+|REDEEM_CODE_PEPPER .*)$/.test(err.message)
        ? err.message : 'the signing key could not be read';
      console.error('redeem-code: not configured: ' + message);
      return server();
    }
  }
  const signingWith: CryptoKey | null = signer;
  return handleRedeemCode(req, {
    config: { enabled, pepper, requireAttest: switchedOn('REDEEM_REQUIRE_ATTEST'), attest: attestConfig() },
    rpc,
    signToken: (payload: string) => {
      if (!signingWith) return Promise.reject(new Error('not configured'));
      return signedToken(signingWith, payload);
    },
    now: () => new Date(),
    log: (level, message) => (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(message),
  });
});
