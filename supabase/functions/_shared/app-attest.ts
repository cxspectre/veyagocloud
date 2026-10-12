/* Apple App Attest on the server: the checks Apple lists in "Validating apps that connect to your
 * server", one by one, each with the short reason a refusal is logged under.
 *
 * Attestation (once per install): the app's Secure Enclave key, certified by Apple.
 *   chain   the credential certificate → Apple App Attestation CA 1 → the pinned Apple root
 *   nonce   SHA-256(authData ‖ clientDataHash) is the certificate's 1.2.840.113635.100.8.2
 *   key-id  SHA-256 of the certificate's public key is the key id the app sent
 *   app-id  authData's RP ID hash is SHA-256("<team id>.app.veyago.Provisum")
 *   counter authData's counter is 0
 *   environment  aaguid "appattest\0…" (production), or "appattestdevelop" only when allowed
 *   credential-id  authData's credential id is the key id
 * Assertion (every request): the stored key signed SHA-256(authData ‖ clientDataHash) (ECDSA
 *   with SHA-256 over that nonce, as a real device signs it), for our App ID, with a counter
 *   above the last one stored.
 *
 * Verified against real Apple-issued objects (app-attest-vectors.fixture.json) and constructed
 * ones that fail one check at a time (app-attest.test.js). Web Crypto only; no npm package.
 */

import { DerError, TAG, ecdsaSignatureToRaw, expectTlv, pemToDer, readChildren } from './der.ts';
import { isCertificateAuthority, isCurrent, parseCertificate, verifySignedBy, type EcCertificate } from './x509-ec.ts';
import { decodeCbor } from './cbor.ts';

/* https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
   SHA-256 fingerprint 1C:B9:82:3B:A2:8B:A6:AD:2D:33:A0:06:94:1D:E2:AE:4F:51:3E:F1:D4:E8:31:B9:F7:E0:FA:7B:62:42:C9:32
   (valid until 2045; app-attest.test.js checks it signed itself and still has this fingerprint). */
export const APPLE_APP_ATTEST_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

const NONCE_EXTENSION = '1.2.840.113635.100.8.2';
const AAGUID_PRODUCTION = 'appattest\0\0\0\0\0\0\0';
const AAGUID_DEVELOPMENT = 'appattestdevelop';
const FLAG_ATTESTED_DATA = 0x40;

export type AttestEnvironment = 'production' | 'development';
export type Refusal = { ok: false; reason: string };

export interface AttestPolicy {
  appId: string;               // "<team id>.<bundle id>"
  allowDevelopment: boolean;
  now: Date;
  rootPem?: string;            // tests only; the Apple root otherwise
}

/** What the server keeps for an attested key: its id, its public point (base64), its environment. */
export interface AttestedKey {
  keyId: string;
  publicKey: string;
  environment: AttestEnvironment;
}

export interface AuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  counter: number;
  aaguid?: string;
  credentialId?: Uint8Array;
}

const encoder = new TextEncoder();

export async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const total = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    total.set(p, at);
    at += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', total));
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The client data an attestation signs: SHA-256 of the challenge's UTF-8 text. */
export function attestationClientDataHash(challenge: string): Promise<Uint8Array> {
  return sha256(encoder.encode(challenge));
}

/** The client data an assertion signs: SHA-256(challenge text ‖ SHA-256(request body)). The
    challenge is always 55 characters, so the two parts cannot be cut differently. */
export async function assertionClientDataHash(challenge: string, body: Uint8Array): Promise<Uint8Array> {
  return sha256(encoder.encode(challenge), await sha256(body));
}

/** rpIdHash (32) ‖ flags (1) ‖ counter (4) [‖ aaguid (16) ‖ id length (2) ‖ credential id ‖ COSE key]. */
export function parseAuthenticatorData(bytes: Uint8Array, attested: boolean): AuthenticatorData {
  if (bytes.length < 37) throw new DerError('authenticator data too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: AuthenticatorData = { rpIdHash: bytes.subarray(0, 32), flags: bytes[32], counter: view.getUint32(33) };
  if (!attested) return out;
  if (!(out.flags & FLAG_ATTESTED_DATA) || bytes.length < 55) throw new DerError('no attested credential data');
  const idLength = view.getUint16(53);
  if (bytes.length < 55 + idLength) throw new DerError('credential id');
  out.aaguid = String.fromCharCode(...bytes.subarray(37, 53));
  out.credentialId = bytes.subarray(55, 55 + idLength);
  return out;
}

/* The single OCTET STRING inside the nonce extension: SEQUENCE { [1] EXPLICIT OCTET STRING }. */
function certificateNonce(cert: EcCertificate): Uint8Array | null {
  const value = cert.extensions.get(NONCE_EXTENSION);
  if (!value) return null;
  try {
    const [tagged] = readChildren(expectTlv(value, 0, TAG.sequence));
    if (!tagged || tagged.tag !== 0xa1) return null;
    const [nonce] = readChildren(tagged);
    return nonce && nonce.tag === TAG.octetString ? nonce.value : null;
  } catch {
    return null;
  }
}

interface AttestationObject {
  leaf: EcCertificate;
  intermediate: EcCertificate;
  authData: Uint8Array;
}

function readAttestationObject(bytes: Uint8Array): AttestationObject | null {
  try {
    const top = decodeCbor(bytes);
    if (!(top instanceof Map) || top.get('fmt') !== 'apple-appattest') return null;
    const statement = top.get('attStmt');
    const authData = top.get('authData');
    if (!(statement instanceof Map) || !(authData instanceof Uint8Array)) return null;
    const x5c = statement.get('x5c');
    if (!Array.isArray(x5c) || x5c.length < 2 || !x5c.every((c) => c instanceof Uint8Array)) return null;
    const leaf = parseCertificate(x5c[0] as Uint8Array);
    if (leaf.curve !== 'P-256') return null;
    return { leaf, intermediate: parseCertificate(x5c[1] as Uint8Array), authData };
  } catch {
    return null;
  }
}

/* The credential certificate chains to the pinned root, each signature, each certificate's dates. */
async function chainReason(o: AttestationObject, policy: AttestPolicy): Promise<string | null> {
  const root = parseCertificate(pemToDer(policy.rootPem ?? APPLE_APP_ATTEST_ROOT_PEM));
  const signed = await verifySignedBy(o.intermediate, root) && isCertificateAuthority(o.intermediate) &&
    await verifySignedBy(o.leaf, o.intermediate);
  if (!signed) return 'chain';
  return [root, o.intermediate, o.leaf].every((c) => isCurrent(c, policy.now)) ? null : 'expired';
}

/** Apple's nine attestation steps. On success, the key to store. */
export async function verifyAttestation(attestation: Uint8Array, keyId: string, clientDataHash: Uint8Array,
                                        policy: AttestPolicy): Promise<{ ok: true; key: AttestedKey } | Refusal> {
  const refuse = (reason: string): Refusal => ({ ok: false, reason });
  const o = readAttestationObject(attestation);
  if (!o) return refuse('format');
  let auth: AuthenticatorData;
  let keyIdBytes: Uint8Array;
  try {
    auth = parseAuthenticatorData(o.authData, true);
    keyIdBytes = base64ToBytes(keyId);
  } catch {
    return refuse('format');
  }
  const chain = await chainReason(o, policy);
  if (chain) return refuse(chain);
  const nonce = certificateNonce(o.leaf);
  if (!nonce || !same(nonce, await sha256(o.authData, clientDataHash))) return refuse('nonce');
  if (!same(await sha256(o.leaf.point), keyIdBytes)) return refuse('key-id');
  if (!same(auth.rpIdHash, await sha256(encoder.encode(policy.appId)))) return refuse('app-id');
  if (auth.counter !== 0) return refuse('counter');
  const environment: AttestEnvironment | null = auth.aaguid === AAGUID_PRODUCTION ? 'production'
    : auth.aaguid === AAGUID_DEVELOPMENT && policy.allowDevelopment ? 'development' : null;
  if (!environment) return refuse('environment');
  if (!auth.credentialId || !same(auth.credentialId, keyIdBytes)) return refuse('credential-id');
  return { ok: true, key: { keyId, publicKey: bytesToBase64(o.leaf.point), environment } };
}

/** An assertion by a stored key. On success, the new counter to store (only if it still rises). */
export async function verifyAssertion(assertion: Uint8Array, clientDataHash: Uint8Array,
                                      key: { publicKey: string; signCount: number },
                                      policy: { appId: string }): Promise<{ ok: true; counter: number } | Refusal> {
  const refuse = (reason: string): Refusal => ({ ok: false, reason });
  let signature: Uint8Array;
  let authData: Uint8Array;
  let auth: AuthenticatorData;
  let publicKey: CryptoKey;
  try {
    const top = decodeCbor(assertion);
    if (!(top instanceof Map)) return refuse('format');
    const sig = top.get('signature');
    const data = top.get('authenticatorData');
    if (!(sig instanceof Uint8Array) || !(data instanceof Uint8Array)) return refuse('format');
    signature = sig;
    authData = data;
    auth = parseAuthenticatorData(authData, false);
    publicKey = await crypto.subtle.importKey('raw', base64ToBytes(key.publicKey), { name: 'ECDSA', namedCurve: 'P-256' },
                                              false, ['verify']);
  } catch {
    return refuse('format');
  }
  const nonce = await sha256(authData, clientDataHash);
  let valid = false;
  try {
    valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, ecdsaRaw(signature), nonce);
  } catch {
    valid = false;
  }
  if (!valid) return refuse('signature');
  if (!same(auth.rpIdHash, await sha256(encoder.encode(policy.appId)))) return refuse('app-id');
  if (!(auth.counter > key.signCount)) return refuse('counter');
  return { ok: true, counter: auth.counter };
}

/* A device's assertion signature is DER; Web Crypto wants r ‖ s. A malformed one never verifies. */
function ecdsaRaw(der: Uint8Array): Uint8Array {
  try {
    return ecdsaSignatureToRaw(der, 32);
  } catch {
    return new Uint8Array(64);
  }
}
