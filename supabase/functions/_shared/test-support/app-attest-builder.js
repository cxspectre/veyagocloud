/* Builds App Attest objects the way Apple's servers and a device's Secure Enclave do, with
   throwaway keys: a P-384 root and intermediate, a P-256 credential certificate carrying the nonce
   extension, the CBOR attestation object, and assertions signed by the credential key. Every
   piece can be bent one way at a time, so each check in _shared/app-attest.ts has a test that
   only that check fails. The real Apple-issued vectors are in app-attest.fixtures.json. */
'use strict';

const crypto = require('node:crypto');

const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();

/* ---- DER, just enough to write certificates ---------------------------------------------------- */

const derLength = (n) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return Buffer.concat([Buffer.from([tag, ...derLength(body.length)]), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const oid = (dotted) => {
  const arcs = dotted.split('.').map(Number);
  const out = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const bytes = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) bytes.unshift((v & 0x7f) | 0x80);
    out.push(...bytes);
  }
  return tlv(0x06, Buffer.from(out));
};
const utcTime = (date) => tlv(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = (cn) => seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn)))));
const extension = (id, value, critical) =>
  seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));

const ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const ECDSA_SHA384 = '1.2.840.10045.4.3.3';
const NONCE_OID = '1.2.840.113635.100.8.2';

/* A certificate for `subject` (a public KeyObject), signed by `issuer` (a private KeyObject). */
function certificate({ subject, issuer, subjectName, issuerName, ca, nonce, nonceValue, hash = 'sha256',
                       notBefore = new Date('2024-01-01T00:00:00Z'), notAfter = new Date('2030-01-01T00:00:00Z') }) {
  const algorithm = hash === 'sha384' ? ECDSA_SHA384 : ECDSA_SHA256;
  const extensions = [];
  if (ca !== undefined) extensions.push(extension('2.5.29.19', ca ? seq(tlv(0x01, Buffer.from([0xff]))) : seq(), true));
  if (nonce) extensions.push(extension(NONCE_OID, nonceValue || seq(tlv(0xa1, tlv(0x04, nonce)))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, crypto.randomBytes(8)), seq(oid(algorithm)),
    name(issuerName), seq(utcTime(notBefore), utcTime(notAfter)), name(subjectName),
    subject.export({ type: 'spki', format: 'der' }),
    ...(extensions.length ? [tlv(0xa3, seq(...extensions))] : []));
  const signature = crypto.sign(hash, tbs, issuer);
  return seq(tbs, seq(oid(algorithm)), tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

const pem = (der) => '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').replace(/(.{64})/g, '$1\n') +
  '\n-----END CERTIFICATE-----\n';

/* ---- CBOR, the subset an attestation object uses ----------------------------------------------- */

function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
    if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

/* ---- The chain, the attestation, the assertions ------------------------------------------------ */

const AAGUID = {
  production: Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)]),
  development: Buffer.from('appattestdevelop'),
};

function chain() {
  const root = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const intermediate = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const rootCert = certificate({ subject: root.publicKey, issuer: root.privateKey, subjectName: 'Test Root',
                                 issuerName: 'Test Root', ca: true, hash: 'sha384' });
  const intermediateCert = certificate({ subject: intermediate.publicKey, issuer: root.privateKey,
                                         subjectName: 'Test CA 1', issuerName: 'Test Root', ca: true, hash: 'sha384' });
  return { root, intermediate, rootCert, intermediateCert, rootPem: pem(rootCert) };
}

const uint32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const uint16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const rawPoint = (publicKey) => publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);

/* An attestation of a fresh P-256 key. `bend` changes one thing: { counter, aaguid, credentialId,
   appId, nonce, leafIssuer, leafCurve, noNonce, fmt, x5c, flags, notAfter }. */
function attestation(ca, { appId, clientDataHash, bend = {} }) {
  const key = crypto.generateKeyPairSync('ec', { namedCurve: bend.leafCurve || 'P-256' });
  const point = rawPoint(key.publicKey);
  const keyId = sha256(point);
  const credentialId = bend.credentialId || keyId;
  const cose = cbor(new Map([[1, 2], [3, -7]]));
  const authData = Buffer.concat([
    sha256(bend.appId || appId), Buffer.from([bend.flags === undefined ? 0x40 : bend.flags]),
    uint32(bend.counter || 0), bend.aaguid || AAGUID.production, uint16(credentialId.length), credentialId, cose]);
  const nonce = bend.nonce || sha256(authData, clientDataHash);
  const leaf = certificate({
    subject: key.publicKey, issuer: bend.leafIssuer || ca.intermediate.privateKey,
    subjectName: keyId.toString('hex'), issuerName: 'Test CA 1', nonce: bend.noNonce ? null : nonce,
    nonceValue: bend.nonceValue, notAfter: bend.notAfter,
  });
  const object = {
    fmt: bend.fmt || 'apple-appattest',
    attStmt: { x5c: bend.x5c ? bend.x5c(leaf, ca.intermediateCert) : [leaf, ca.intermediateCert], receipt: Buffer.from('receipt') },
    authData,
  };
  return { key, keyId: keyId.toString('base64'), publicKey: point.toString('base64'), attestation: cbor(object) };
}

/* An assertion by `key` (a P-256 key pair) over `clientDataHash`, with sign count `counter`. */
function assertion({ key, appId, counter, clientDataHash, bend = {} }) {
  const authData = Buffer.concat([sha256(appId), Buffer.from([0x40]), uint32(counter)]);
  const nonce = sha256(authData, clientDataHash);
  const signature = crypto.sign('sha256', bend.signOver || nonce, key.privateKey);
  return cbor({ signature, authenticatorData: bend.authData || authData });
}

module.exports = { sha256, tlv, seq, oid, cbor, certificate, pem, chain, attestation, assertion, AAGUID, rawPoint };
