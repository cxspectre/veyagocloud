/* The signature file of a Wallet pass: a detached PKCS #7 signature over
 * manifest.json, made with the Pass Type ID certificate and carrying Apple's
 * WWDR intermediate, as Wallet requires.
 *
 * node-forge is passed in rather than imported, because Deno and Node name the
 * same package differently ('npm:node-forge@1.4.0' in the Edge Function,
 * 'node-forge' in the tests). Everything else here is plain TypeScript.
 */

// deno-lint-ignore no-explicit-any
type Forge = any;

export interface SigningKeys {
  certPem: string;      // the Pass Type ID certificate
  keyPem: string;       // its private key (unencrypted PEM, held only in the function's secrets)
  wwdrPem: string;      // Apple Worldwide Developer Relations intermediate (G4)
}

function toBinaryString(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

function fromBinaryString(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/* PEM secrets are often pasted with literal "\n" sequences; accept both. */
export function normalisePem(pem: string): string {
  return pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem;
}

export function signManifest(forge: Forge, manifest: Uint8Array, keys: SigningKeys, now: Date = new Date()): Uint8Array {
  const cert = forge.pki.certificateFromPem(normalisePem(keys.certPem));
  const wwdr = forge.pki.certificateFromPem(normalisePem(keys.wwdrPem));
  const key = forge.pki.privateKeyFromPem(normalisePem(keys.keyPem));

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(toBinaryString(manifest));
  p7.addCertificate(cert);
  p7.addCertificate(wwdr);
  p7.addSigner({
    key,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: now },
    ],
  });
  p7.sign({ detached: true });
  return fromBinaryString(forge.asn1.toDer(p7.toAsn1()).getBytes());
}
