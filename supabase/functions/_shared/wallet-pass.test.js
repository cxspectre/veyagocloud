/* Tests for the Wallet pass pieces: _shared/wallet-pass.ts (what the app may
   send, the pass it becomes), _shared/zip-store.ts and _shared/pkpass-sign.ts.
   The last test builds a whole .pkpass with a throwaway CA and checks it the
   way Wallet would: the zip opens, every manifest hash matches, and the
   signature verifies over manifest.json with the intermediate included. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { stripTypeScriptTypes } = require('node:module');
const forge = require('node-forge');

const load = (file) => import('data:text/javascript,' +
  encodeURIComponent(stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, file), 'utf8'))));

let W, Z, S;
test.before(async () => {
  [W, Z, S] = await Promise.all([load('wallet-pass.ts'), load('zip-store.ts'), load('pkpass-sign.ts')]);
});

const SERIAL = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ID = { passTypeIdentifier: 'pass.app.veyago.Provisum.emergency', teamIdentifier: 'BGDHS535L3' };
const card = (extra) => W.parseCardRequest(Object.assign({ serial: SERIAL, name: 'Eleanor Hughes' }, extra || {}));

test('a minimal card is accepted, everything else empty', () => {
  const r = card();
  assert.equal(r.ok, true);
  assert.equal(r.value.lang, 'en');
  assert.deepEqual(r.value.allergies, []);
  assert.equal(r.value.notes, '');
});

test('refused: no name, a bad serial, a bad date, a bad phone', () => {
  assert.equal(card({ name: '   ' }).field, 'name');
  assert.equal(W.parseCardRequest({ serial: 'abc', name: 'A' }).field, 'serial');
  assert.equal(card({ dateOfBirth: '1946-02-30' }).field, 'dateOfBirth');
  assert.equal(card({ contacts: [{ name: 'Claire', phone: 'call me maybe' }] }).field, 'contacts');
  assert.equal(W.parseCardRequest(null).ok, false);
  assert.equal(W.parseCardRequest([1, 2]).ok, false);
});

test('text is cleaned and clipped: control characters, spaces, lengths, list sizes', () => {
  const nul = String.fromCharCode(0);
  const r = card({
    name: '  Eleanor' + nul + '   Hughes  ',
    allergies: Array.from({ length: 40 }, (_, i) => 'Allergy ' + i),
    medications: ['x'.repeat(500), '', '  '],
    notes: 'Line one\r\n\r\n\r\n\r\nLine two' + nul,
    contacts: Array.from({ length: 9 }, () => ({ name: 'Claire', relation: 'Daughter', phone: '+1 (555) 010-0199' })),
    lang: 'it',
  }).value;
  assert.equal(r.name, 'Eleanor Hughes');
  assert.equal(r.allergies.length, W.LIMITS.allergies);
  assert.deepEqual(r.medications, ['x'.repeat(W.LIMITS.item)]);
  assert.equal(r.notes, 'Line one\n\nLine two');
  assert.equal(r.contacts.length, W.LIMITS.contacts);
  assert.equal(r.lang, 'en', 'an unknown language falls back to English');
});

test('the front shows blood type, name, the first allergies and who to call; empty fields are left out', () => {
  const pass = W.buildPassJson(card({
    bloodType: 'O+',
    allergies: ['Penicillin', 'Latex', 'Shellfish', 'Ibuprofen', 'Sulfa'],
    contacts: [{ name: 'No phone' }, { name: 'Claire', relation: 'Daughter', phone: '+1 555 010 0199' }],
  }).value, ID);
  assert.equal(pass.formatVersion, 1);
  assert.equal(pass.serialNumber, SERIAL);
  assert.equal(pass.sharingProhibited, true);
  assert.deepEqual(pass.generic.headerFields, [{ key: 'blood', label: 'BLOOD TYPE', value: 'O+' }]);
  assert.equal(pass.generic.primaryFields[0].value, 'Eleanor Hughes');
  assert.equal(pass.generic.secondaryFields[0].value, 'Penicillin, Latex, Shellfish +2 more on the back');
  assert.equal(pass.generic.auxiliaryFields[0].value, 'Claire (Daughter) · +1 555 010 0199');
  const keys = pass.generic.backFields.map((f) => f.key);
  assert.deepEqual(keys, ['allergiesBack', 'contacts', 'about']);

  const bare = W.buildPassJson(card().value, ID);
  assert.deepEqual(bare.generic.headerFields, []);
  assert.deepEqual(bare.generic.secondaryFields, []);
  assert.deepEqual(bare.generic.auxiliaryFields, []);
});

test('Spanish labels when the app is in Spanish', () => {
  const pass = W.buildPassJson(card({ lang: 'es', bloodType: 'A-' }).value, ID);
  assert.equal(pass.logoText, 'Tarjeta de emergencia');
  assert.equal(pass.generic.headerFields[0].label, 'GRUPO SANGUÍNEO');
});

test('German, French and Dutch labels, and an unknown language falls back to English', () => {
  const de = W.buildPassJson(card({ lang: 'de', bloodType: 'A-' }).value, ID);
  assert.equal(de.logoText, 'Notfallkarte');
  assert.equal(de.generic.headerFields[0].label, 'BLUTGRUPPE');
  const fr = W.buildPassJson(card({ lang: 'fr' }).value, ID);
  assert.equal(fr.logoText, 'Carte d’urgence');
  const nl = W.buildPassJson(card({ lang: 'nl' }).value, ID);
  assert.equal(nl.logoText, 'Noodkaart');
  assert.equal(card({ lang: 'it' }).value.lang, 'en');
  for (const lang of Object.keys(W.LABELS)) {
    assert.deepEqual(Object.keys(W.LABELS[lang]).sort(), Object.keys(W.LABELS.en).sort(), lang + ' has every label');
  }
});

test('the manifest lists every file with its SHA-1, sorted', async () => {
  const m = await W.buildManifest({ 'pass.json': new TextEncoder().encode('{}'), 'icon.png': new Uint8Array([1, 2, 3]) });
  assert.deepEqual(Object.keys(m), ['icon.png', 'pass.json']);
  assert.equal(m['pass.json'], 'bf21a9e8fbc5a3846fb05b4fa0859e0917b2202f');
});

test('crc32 matches the reference value', () => {
  assert.equal(Z.crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('the zip writer refuses unsafe or repeated names', () => {
  const d = new Uint8Array([1]);
  assert.throws(() => Z.zipStore([{ name: '../x', data: d }]), /bad entry name/);
  assert.throws(() => Z.zipStore([{ name: 'a', data: d }, { name: 'a', data: d }]), /duplicate/);
});

function throwawayKeys() {
  const make = (subject, issuer, signingKey, isCa) => {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '0' + Math.floor(Math.random() * 1e9);
    cert.validity.notBefore = new Date(Date.now() - 864e5);
    cert.validity.notAfter = new Date(Date.now() + 864e5);
    cert.setSubject([{ name: 'commonName', value: subject }]);
    cert.setIssuer([{ name: 'commonName', value: issuer }]);
    cert.setExtensions([{ name: 'basicConstraints', cA: isCa }]);
    cert.sign(signingKey || keys.privateKey, forge.md.sha256.create());
    return { keys, cert };
  };
  const ca = make('Test WWDR', 'Test WWDR', null, true);
  const leaf = make('Pass Type ID: test', 'Test WWDR', ca.keys.privateKey, false);
  return {
    caPem: forge.pki.certificateToPem(ca.cert),
    certPem: forge.pki.certificateToPem(leaf.cert),
    keyPem: forge.pki.privateKeyToPem(leaf.keys.privateKey),
  };
}

test('a whole pass: the zip opens, the manifest matches, the signature verifies', async () => {
  const k = throwawayKeys();
  const files = {
    'pass.json': new TextEncoder().encode(JSON.stringify(W.buildPassJson(card({ bloodType: 'O+' }).value, ID))),
    'icon.png': new Uint8Array([137, 80, 78, 71]),
  };
  const manifest = new TextEncoder().encode(JSON.stringify(await W.buildManifest(files)));
  const signature = S.signManifest(forge, manifest, { certPem: k.certPem, keyPem: k.keyPem.replace(/\n/g, '\\n'), wwdrPem: k.caPem });
  const pkpass = Z.zipStore([
    ...Object.keys(files).sort().map((name) => ({ name, data: files[name] })),
    { name: 'manifest.json', data: manifest },
    { name: 'signature', data: signature },
  ]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkpass-'));
  try {
    const file = path.join(dir, 'card.pkpass');
    fs.writeFileSync(file, pkpass);
    execFileSync('unzip', ['-q', '-o', file, '-d', path.join(dir, 'out')]);
    const out = (n) => fs.readFileSync(path.join(dir, 'out', n));
    const crypto = require('node:crypto');
    const listed = JSON.parse(out('manifest.json'));
    for (const name of Object.keys(files)) {
      assert.equal(listed[name], crypto.createHash('sha1').update(out(name)).digest('hex'), name);
    }
    fs.writeFileSync(path.join(dir, 'ca.pem'), k.caPem);
    /* openssl prints "Verification successful" and exits 0 only if the
       detached signature covers manifest.json and chains to the CA. */
    execFileSync('openssl', ['smime', '-verify', '-binary', '-inform', 'DER',
      '-in', path.join(dir, 'out', 'signature'), '-content', path.join(dir, 'out', 'manifest.json'),
      '-CAfile', path.join(dir, 'ca.pem'), '-purpose', 'any', '-out', path.join(dir, 'verified')], { stdio: 'pipe' });
    assert.deepEqual(fs.readFileSync(path.join(dir, 'verified')), out('manifest.json'));
    /* The intermediate travels inside the signature, as Wallet requires. */
    const certs = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-in', path.join(dir, 'out', 'signature'), '-print_certs'], { encoding: 'utf8' });
    assert.match(certs, /Test WWDR/);
    assert.match(certs, /Pass Type ID: test/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
