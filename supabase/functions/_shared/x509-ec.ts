/* The X.509 certificates App Attest uses, read and checked with Web Crypto: elliptic-curve keys
 * (P-256 and P-384) and ECDSA signatures, which is all Apple's App Attest chain contains. It reads
 * only what the checks need (the signed part, the key, the dates, the extensions) and refuses any
 * other kind of key or signature rather than guess.
 *
 * node-forge, which signs the passes, cannot help here: it only reads RSA keys.
 *
 * Deno/Node-neutral (Web Crypto); tested with node --test (app-attest.test.js).
 */

import { DerError, TAG, expectTlv, readChildren, readTime, ecdsaSignatureToRaw, oidString, type Tlv } from './der.ts';

export type Curve = 'P-256' | 'P-384';

export interface EcCertificate {
  tbs: Uint8Array;                     // the signed part, exactly as signed
  signatureAlgorithm: string;          // OID
  signature: Uint8Array;               // DER ECDSA signature
  spki: Uint8Array;                    // SubjectPublicKeyInfo, as Web Crypto imports it
  curve: Curve;
  point: Uint8Array;                   // the public key, uncompressed (0x04 ‖ X ‖ Y)
  notBefore: Date;
  notAfter: Date;
  extensions: Map<string, Uint8Array>; // OID → the extension's value (inside its OCTET STRING)
}

const EC_PUBLIC_KEY = '1.2.840.10045.2.1';
const CURVES: Record<string, { curve: Curve; size: number }> = {
  '1.2.840.10045.3.1.7': { curve: 'P-256', size: 32 },
  '1.3.132.0.34': { curve: 'P-384', size: 48 },
};
const HASHES: Record<string, string> = {
  '1.2.840.10045.4.3.2': 'SHA-256',
  '1.2.840.10045.4.3.3': 'SHA-384',
};
const BASIC_CONSTRAINTS = '2.5.29.19';

function readKey(spki: Tlv): { curve: Curve; point: Uint8Array } {
  const [algorithm, key] = readChildren(spki);
  if (!algorithm || algorithm.tag !== TAG.sequence || !key || key.tag !== TAG.bitString) throw new DerError('key');
  const [kind, params] = readChildren(algorithm);
  if (!kind || kind.tag !== TAG.oid || oidString(kind.value) !== EC_PUBLIC_KEY) throw new DerError('not an EC key');
  if (!params || params.tag !== TAG.oid) throw new DerError('key');
  const known = CURVES[oidString(params.value)];
  if (!known) throw new DerError('curve');
  const point = key.value.subarray(1);
  if (key.value[0] !== 0 || point.length !== 1 + 2 * known.size || point[0] !== 4) throw new DerError('point');
  return { curve: known.curve, point };
}

function readExtensions(field: Tlv | undefined): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (!field) return out;
  if (field.tag !== 0xa3) throw new DerError('extensions');
  const [list] = readChildren(field);
  if (!list || list.tag !== TAG.sequence) throw new DerError('extensions');
  for (const ext of readChildren(list)) {
    const parts = readChildren(ext);
    const id = parts[0];
    const value = parts[parts.length - 1];
    if (!id || id.tag !== TAG.oid || !value || value.tag !== TAG.octetString || parts.length > 3) throw new DerError('extension');
    const name = oidString(id.value);
    if (out.has(name)) throw new DerError('repeated extension');
    out.set(name, value.value);
  }
  return out;
}

/** A certificate's parts, or a DerError when it is not an EC certificate we can check. */
export function parseCertificate(der: Uint8Array): EcCertificate {
  const cert = expectTlv(der, 0, TAG.sequence);
  if (cert.end !== der.length) throw new DerError('trailing bytes');
  const [tbs, algorithm, signature] = readChildren(cert);
  if (!tbs || tbs.tag !== TAG.sequence || !algorithm || algorithm.tag !== TAG.sequence || !signature ||
      signature.tag !== TAG.bitString || signature.value[0] !== 0) {
    throw new DerError('certificate');
  }
  const fields = readChildren(tbs);
  const at = fields[0]?.tag === 0xa0 ? 1 : 0;                       // the optional version
  const [, , , validity, , spki] = fields.slice(at);                // serial, signature, issuer, …
  if (!validity || validity.tag !== TAG.sequence || !spki || spki.tag !== TAG.sequence) throw new DerError('certificate');
  const [notBefore, notAfter] = readChildren(validity);
  if (!notBefore || !notAfter) throw new DerError('validity');
  const extensionsField = fields.slice(at + 6).find((f) => f.tag === 0xa3);
  const [algorithmId] = readChildren(algorithm);
  if (!algorithmId || algorithmId.tag !== TAG.oid) throw new DerError('algorithm');
  return {
    tbs: tbs.raw,
    signatureAlgorithm: oidString(algorithmId.value),
    signature: signature.value.subarray(1),
    spki: spki.raw,
    ...readKey(spki),
    notBefore: readTime(notBefore),
    notAfter: readTime(notAfter),
    extensions: readExtensions(extensionsField),
  };
}

/** True when `issuer`'s key made `child`'s signature. False for anything else, never a throw. */
export async function verifySignedBy(child: EcCertificate, issuer: EcCertificate): Promise<boolean> {
  const hash = HASHES[child.signatureAlgorithm];
  if (!hash) return false;
  try {
    const key = await crypto.subtle.importKey('spki', issuer.spki, { name: 'ECDSA', namedCurve: issuer.curve }, false, ['verify']);
    const raw = ecdsaSignatureToRaw(child.signature, issuer.curve === 'P-256' ? 32 : 48);
    return await crypto.subtle.verify({ name: 'ECDSA', hash }, key, raw, child.tbs);
  } catch {
    return false;
  }
}

/** Whether the certificate may issue others (basicConstraints with cA true). */
export function isCertificateAuthority(cert: EcCertificate): boolean {
  const value = cert.extensions.get(BASIC_CONSTRAINTS);
  if (!value) return false;
  try {
    const seq = expectTlv(value, 0, TAG.sequence);
    const [flag] = readChildren(seq);
    return !!flag && flag.tag === TAG.boolean && flag.value.length === 1 && flag.value[0] !== 0;
  } catch {
    return false;
  }
}

/** Whether `now` is inside the certificate's dates. */
export function isCurrent(cert: EcCertificate, now: Date): boolean {
  return now >= cert.notBefore && now <= cert.notAfter;
}
