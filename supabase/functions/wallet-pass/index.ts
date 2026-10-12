/* wallet-pass — signs a Provisum emergency card as an Apple Wallet pass.
 *
 * Deploy:  supabase functions deploy wallet-pass --no-verify-jwt
 * Secrets: PASS_TYPE_ID     pass.app.veyago.Provisum.emergency
 *          PASS_TEAM_ID     the Apple Developer team id (BGDHS535L3)
 *          PASS_CERT_PEM    the Pass Type ID certificate, PEM
 *          PASS_KEY_PEM     its private key, unencrypted PEM
 *          PASS_WWDR_PEM    Apple WWDR intermediate certificate (G4), PEM
 *          WALLET_IP_SALT   salt for the IP hash (any long random string); also keys the challenges
 *          tools/wallet-pass-secrets.sh sets all of them from a .p12.
 *          WALLET_REQUIRE_ATTEST  "on" refuses requests without a valid App Attest assertion.
 *                           Off by default: switch it on only once real devices show
 *                           "wallet-pass: attestation ok" in the logs (MOVE.md, App Attest).
 *          WALLET_ATTEST_ALLOW_DEVELOPMENT  "on" also accepts Xcode-signed (sandbox) keys. Never in
 *                           production.
 *          WALLET_ATTEST_APP_ID  only if the App ID prefix is not PASS_TEAM_ID.
 *          SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come from Supabase itself.
 * Migrations: 0070_wallet_pass_quota.sql, 0071_wallet_pass_signed_ceiling.sql,
 *             0072_wallet_pass_attest_keys.sql, 0073_wallet_pass_quota_blocks.sql
 * Dependencies: node-forge, pinned to 1.4.0 here and in deno.lock. Nothing else from npm.
 *
 * Why it exists: Wallet only accepts passes signed with a Pass Type ID certificate, and Apple says
 * never to sign on the device (the key would ship inside the app). So the app sends the card fields
 * the person chose to show, and this signs them. It is deliberately forgetful:
 *
 *   • Nothing from the request is stored, and nothing from it is logged — not the body, not a
 *     name, not an error that quotes it. What is written: a salted hash of the caller's IP (or
 *     IPv6 /64, /56 and /48) per attempt and a bare timestamp per signed pass, both deleted after a
 *     day; and, for App Attest, each install's key id, public key and counter, with days only (no
 *     IP, nothing from a card).
 *   • It only ever builds one layout (the emergency card) from a fixed set of cleaned, clipped
 *     fields (_shared/wallet-pass.ts), so it cannot be used to sign arbitrary passes under the
 *     Provisum pass type. With App Attest on, only the genuine app on a real device gets one.
 *   • It is meant for the app, not for web pages: a request with an Origin header is refused.
 *   • A per-caller and a global hourly quota live in Postgres; the global one counts signed passes
 *     only, so refusals cannot use it up, and requests without App Attest proof get only a share
 *     of it. The limiter failing means "no", never "yes".
 *
 * Everything that decides an answer is in _shared/wallet-pass-flow.ts (tested); this file only
 * wires in the secrets, the database and the signer.
 *
 * node-forge's one open advisory (GHSA-86w9-cpqp-85rv) is in signature VERIFICATION; this function
 * only signs with it. App Attest's certificates are verified with Web Crypto (_shared/x509-ec.ts).
 */

import forge from 'npm:node-forge@1.4.0';
import { buildManifest, buildPassJson, passImageNames, type CardRequest } from '../_shared/wallet-pass.ts';
import { signManifest } from '../_shared/pkpass-sign.ts';
import { zipStore } from '../_shared/zip-store.ts';
import { PASS_ART_BASE64 } from '../_shared/wallet-pass-art.ts';
import { handleWalletPass } from '../_shared/wallet-pass-flow.ts';
import { postgrestRpc } from '../_shared/wallet-pass-db.ts';

/* The app whose App Attest keys are accepted, after the team id: "<team>.app.veyago.Provisum". */
const APP_BUNDLE_ID = 'app.veyago.Provisum';

interface Config {
  passType: string;
  team: string;
  cert: string;
  key: string;
  wwdr: string;
  salt: string;
  supabaseUrl: string;
  serviceKey: string;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function secret(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error('missing secret ' + name);
  return v;
}

const switchedOn = (name: string) => /^(on|true|1|yes)$/i.test(Deno.env.get(name) ?? '');

async function buildPass(card: CardRequest, config: Config): Promise<Uint8Array> {
  const passJson = buildPassJson(card, { passTypeIdentifier: config.passType, teamIdentifier: config.team });
  const files: Record<string, Uint8Array> = { 'pass.json': new TextEncoder().encode(JSON.stringify(passJson)) };
  /* Nine images, or six when the allergies need the whole row and the sign plate gives way. */
  for (const name of passImageNames(card)) files[name] = base64ToBytes(PASS_ART_BASE64[name]);
  const manifest = new TextEncoder().encode(JSON.stringify(await buildManifest(files)));
  const signature = signManifest(forge, manifest, { certPem: config.cert, keyPem: config.key, wwdrPem: config.wwdr });
  return zipStore([
    ...Object.keys(files).sort().map((name) => ({ name, data: files[name] })),
    { name: 'manifest.json', data: manifest },
    { name: 'signature', data: signature },
  ]);
}

Deno.serve((req: Request) => {
  let config: Config;
  try {
    config = {
      passType: secret('PASS_TYPE_ID'),
      team: secret('PASS_TEAM_ID'),
      cert: secret('PASS_CERT_PEM'),
      key: secret('PASS_KEY_PEM'),
      wwdr: secret('PASS_WWDR_PEM'),
      salt: secret('WALLET_IP_SALT'),
      supabaseUrl: secret('SUPABASE_URL'),
      serviceKey: secret('SUPABASE_SERVICE_ROLE_KEY'),
    };
  } catch (err) {
    console.error('wallet-pass: not configured:', (err as Error).message);
    return new Response(JSON.stringify({ ok: false, error: 'server' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  return handleWalletPass(req, {
    config: {
      salt: config.salt,
      requireAttest: switchedOn('WALLET_REQUIRE_ATTEST'),
      allowDevelopment: switchedOn('WALLET_ATTEST_ALLOW_DEVELOPMENT'),
      appId: Deno.env.get('WALLET_ATTEST_APP_ID') || config.team + '.' + APP_BUNDLE_ID,
    },
    rpc: postgrestRpc(fetch, config.supabaseUrl, config.serviceKey),
    signPass: (card) => buildPass(card, config),
    now: () => new Date(),
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    log: (level, message) => (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(message),
  });
});
