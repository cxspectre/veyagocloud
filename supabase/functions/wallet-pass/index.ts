/* wallet-pass — signs a Provisum emergency card as an Apple Wallet pass.
 *
 * Deploy:  supabase functions deploy wallet-pass --no-verify-jwt
 * Secrets: PASS_TYPE_ID     pass.app.veyago.Provisum.emergency
 *          PASS_TEAM_ID     the Apple Developer team id (BGDHS535L3)
 *          PASS_CERT_PEM    the Pass Type ID certificate, PEM
 *          PASS_KEY_PEM     its private key, unencrypted PEM
 *          PASS_WWDR_PEM    Apple WWDR intermediate certificate (G4), PEM
 *          WALLET_IP_SALT   salt for the IP hash (any long random string)
 *          tools/wallet-pass-secrets.sh sets all of them from a .p12.
 * Migration: 0070_wallet_pass_quota.sql
 *
 * Why it exists: Wallet only accepts passes signed with a Pass Type ID
 * certificate, and Apple says never to sign on the device (the key would ship
 * inside the app). So the app sends the card fields the person chose to show,
 * and this signs them. It is deliberately forgetful:
 *
 *   • Nothing from the request is stored, and nothing from it is logged —
 *     not the body, not a name, not an error that quotes it. The only thing
 *     written anywhere is a salted hash of the caller's IP for the quota,
 *     deleted after a day. Provisum's "Data Not Collected" label depends on it.
 *   • It only ever builds one layout (the emergency card) from a fixed set of
 *     cleaned, clipped fields (_shared/wallet-pass.ts), so it cannot be used to
 *     sign arbitrary passes under the Provisum pass type.
 *   • It is meant for the app, not for web pages: a request with an Origin
 *     header (every browser sends one on a cross-origin POST) is refused.
 *   • A per-IP and a global hourly quota live in Postgres; the limiter failing
 *     means "no", never "yes".
 *
 * node-forge's one open advisory (GHSA-86w9-cpqp-85rv) is in signature
 * VERIFICATION; this function only signs, with its own keys.
 */

import forge from 'npm:node-forge@1.4.0';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildManifest, buildPassJson, parseCardRequest, passImageNames } from '../_shared/wallet-pass.ts';
import { signManifest } from '../_shared/pkpass-sign.ts';
import { zipStore } from '../_shared/zip-store.ts';
import { PASS_ART_BASE64 } from '../_shared/wallet-pass-art.ts';

const MAX_BODY_BYTES = 16 * 1024;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function secret(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error('missing secret ' + name);
  return v;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  if (req.headers.get('origin')) return json({ ok: false, error: 'forbidden' }, 403);

  let config: { passType: string; team: string; cert: string; key: string; wwdr: string; salt: string };
  try {
    config = {
      passType: secret('PASS_TYPE_ID'),
      team: secret('PASS_TEAM_ID'),
      cert: secret('PASS_CERT_PEM'),
      key: secret('PASS_KEY_PEM'),
      wwdr: secret('PASS_WWDR_PEM'),
      salt: secret('WALLET_IP_SALT'),
    };
  } catch (err) {
    console.error('wallet-pass: not configured:', (err as Error).message);
    return json({ ok: false, error: 'server' }, 500);
  }

  /* Read the body ourselves so an oversized one is refused before parsing. */
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too-large' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json({ ok: false, error: 'Unreadable request.' }, 400);
  }
  const parsed = parseCardRequest(body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error, field: parsed.field }, 400);

  /* The client IP from the edge's own headers only (see website-enquiry for why
     the LAST x-forwarded-for hop is the trustworthy one). */
  const xff = (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = req.headers.get('cf-connecting-ip') ?? xff[xff.length - 1] ?? 'unknown';
  const ipHash = await sha256Hex(ip + '|' + config.salt);
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const { data: allowed, error: quotaErr } = await admin.rpc('take_wallet_pass_quota', { p_ip_hash: ipHash });
  if (quotaErr) {
    console.error('wallet-pass: quota check failed:', quotaErr.message);
    return json({ ok: false, error: 'server' }, 500);
  }
  if (allowed !== true) return json({ ok: false, error: 'rate-limited' }, 429);

  try {
    const passJson = buildPassJson(parsed.value, { passTypeIdentifier: config.passType, teamIdentifier: config.team });
    const files: Record<string, Uint8Array> = { 'pass.json': new TextEncoder().encode(JSON.stringify(passJson)) };
    /* Nine images, or six when the allergies need the whole row and the sign plate gives way. */
    for (const name of passImageNames(parsed.value)) files[name] = base64ToBytes(PASS_ART_BASE64[name]);
    const manifest = new TextEncoder().encode(JSON.stringify(await buildManifest(files)));
    const signature = signManifest(forge, manifest, { certPem: config.cert, keyPem: config.key, wwdrPem: config.wwdr });
    const pkpass = zipStore([
      ...Object.keys(files).sort().map((name) => ({ name, data: files[name] })),
      { name: 'manifest.json', data: manifest },
      { name: 'signature', data: signature },
    ]);
    return new Response(pkpass, {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.pkpass', 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    /* The message of a signing failure never contains card text, but log only
       its name to be certain nothing personal reaches the logs. */
    console.error('wallet-pass: could not build the pass:', (err as Error).name);
    return json({ ok: false, error: 'server' }, 500);
  }
});
