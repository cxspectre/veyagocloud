#!/usr/bin/env node
/* wallet-pass-calibration.js — the one-time device check of the Wallet pass's front budgets.
 *
 *   node tools/wallet-pass-calibration.js [--out dir]               signed with the real Pass Type ID
 *   node tools/wallet-pass-calibration.js --throwaway [--out dir]   a throwaway CA (no device accepts it)
 *
 * FRONT in supabase/functions/_shared/wallet-pass.ts budgets the allergy row in points of SF Pro:
 * 205 beside the Star of Life plate, 307 across the whole pass, on a 375 pt iPhone. This builds
 * .pkpass files with the repo's own code whose allergy value measures a known width by textWidth,
 * so where Wallet starts to cut shows the real room:
 *
 *   beside-<w>    the value measures about <w> pt, the sign plate beside it
 *   full-<w>      the same across the whole row (no plate)
 *   ruler-beside  numbered words "w1 w2 w3 …": the last whole word before the cut gives the room
 *   ruler-full    the same across the whole row
 *   none          no allergies (the conditions take the row)
 *   long-name     a 39-character name (does Wallet shrink the name or cut it?)
 *   call-ruler    the call row, one field across the pass
 *   stress-de     the whole German stress pass as the app would send it: the 39-character name,
 *   stress-es     six allergies, and the 19-character "+49 171 555 0133 12" right-aligned beside
 *                 a long contact name (does Wallet keep the number whole?); Spanish puts "AB−"
 *                 beside the longest logo text
 *
 * Open them on a 375 pt iPhone (SE) and a 430 pt one; set FRONT.besideThumbnail and
 * FRONT.fullWidth to the widest uncut value minus 4. If Wallet cuts the number on a stress pass
 * (it splits the call row its own way), raise FRONT.nameMin until that number stands alone. A
 * real device only opens passes signed with the Pass Type ID certificate: export PASS_CERT_PEM,
 * PASS_KEY_PEM and PASS_WWDR_PEM (the same values as the wallet-pass function's secrets) in your
 * own shell first. --throwaway is for trying the files elsewhere (a device refuses them; a
 * Simulator most likely does too, unconfirmed). Nothing is uploaded and no key is written
 * anywhere; the files land in --out (default: a folder in the system temp dir).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const forge = require('node-forge');

const SHARED = path.resolve(__dirname, '..', 'supabase', 'functions', '_shared');
const ID = {
  passTypeIdentifier: process.env.PASS_TYPE_ID || 'pass.app.veyago.Provisum.emergency',
  teamIdentifier: process.env.PASS_TEAM_ID || 'BGDHS535L3',
};

const load = (file) => import('data:text/javascript,' +
  encodeURIComponent(stripTypeScriptTypes(fs.readFileSync(path.join(SHARED, file), 'utf8'))));

function args(argv) {
  const out = { throwaway: argv.includes('--throwaway'), dir: path.join(os.tmpdir(), 'wallet-pass-calibration') };
  const i = argv.indexOf('--out');
  if (i >= 0) {
    if (!argv[i + 1]) throw new Error('--out needs a folder');
    out.dir = path.resolve(argv[i + 1]);
  }
  return out;
}

function realKeys() {
  const names = ['PASS_CERT_PEM', 'PASS_KEY_PEM', 'PASS_WWDR_PEM'];
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) {
    throw new Error('missing ' + missing.join(', ') + ': export them in your shell (a device opens only passes they sign), or pass --throwaway');
  }
  return { certPem: process.env.PASS_CERT_PEM, keyPem: process.env.PASS_KEY_PEM, wwdrPem: process.env.PASS_WWDR_PEM };
}

function throwawayKeys() {
  const make = (subject, issuer, signingKey, isCa) => {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(8));
    cert.validity.notBefore = new Date(Date.now() - 864e5);
    cert.validity.notAfter = new Date(Date.now() + 30 * 864e5);
    cert.setSubject([{ name: 'commonName', value: subject }]);
    cert.setIssuer([{ name: 'commonName', value: issuer }]);
    cert.setExtensions([{ name: 'basicConstraints', cA: isCa }]);
    cert.sign(signingKey || keys.privateKey, forge.md.sha256.create());
    return { keys, cert };
  };
  const ca = make('Calibration CA', 'Calibration CA', null, true);
  const leaf = make('Pass Type ID: ' + ID.passTypeIdentifier, 'Calibration CA', ca.keys.privateKey, false);
  return { certPem: forge.pki.certificateToPem(leaf.cert), keyPem: forge.pki.privateKeyToPem(leaf.keys.privateKey),
           wwdrPem: forge.pki.certificateToPem(ca.cert) };
}

/* Allergen names joined until the next would pass `target` pt, then thin letters up to it. */
function measuring(W, target) {
  const words = ['Penicillin', 'Latex', 'Sulfa', 'Codeine', 'Iodine', 'Peanuts', 'Eggs', 'Bees', 'Shellfish', 'Aspirin'];
  let text = '';
  for (const w of words) {
    const next = text ? text + ', ' + w : w;
    if (W.textWidth(next) > target) break;
    text = next;
  }
  while (W.textWidth(text + 'i') <= target) text += 'i';
  return text;
}

const RULER = Array.from({ length: 40 }, (_, i) => 'w' + (i + 1)).join(' ');

function cases(W) {
  const list = [];
  for (const w of [195, 200, 205, 210, 215, 220, 225, 230, 240]) list.push({ key: 'beside-' + w, allergyValue: measuring(W, w), plate: true });
  for (const w of [290, 300, 307, 315, 320, 330]) list.push({ key: 'full-' + w, allergyValue: measuring(W, w), plate: false });
  list.push({ key: 'ruler-beside', allergyValue: RULER, plate: true });
  list.push({ key: 'ruler-full', allergyValue: RULER, plate: false });
  list.push({ key: 'none', request: { allergies: [], conditions: ['Atrial fibrillation', 'Type 2 diabetes'] } });
  list.push({ key: 'long-name', request: { name: 'Maria-Theresia van den Berghe-Schönfeld' } });
  list.push({ key: 'call-ruler', callValue: RULER });
  list.push({ key: 'stress-de', whole: STRESS_DE });
  list.push({ key: 'stress-es', whole: STRESS_ES });
  return list;
}

/* The stress passes, whole: everything long at once, with the DNR status as the app sends it. */
const STRESS_DE = {
  lang: 'de', name: 'Maria-Theresia van den Berghe-Schönfeld', dateOfBirth: '1938-11-02', bloodType: 'AB\u2212',
  allergies: ['Penicillin (Anaphylaxie)', 'Acetylsalicylsäure (Asthmaanfall)', 'Latex (Ausschlag)',
              'Kontrastmittel mit Jod (Kreislaufkollaps)', 'Erdnüsse', 'Pflaster'],
  medications: ['Bisoprolol 2,5 mg', 'Torasemid 10 mg', 'Insulin glargin 18 IE', 'Metformin 500 mg', 'Apixaban 2,5 mg'],
  conditions: ['Herzinsuffizienz NYHA III', 'Chronische Niereninsuffizienz Stadium 3b', 'Herzschrittmacher'],
  contacts: [{ name: 'Johanna van den Berghe-Schönfeld', relation: 'Enkelin', phone: '+49 171 555 0133 12' },
             { name: 'Friedrich-Wilhelm Schönfeld', relation: 'Neffe', phone: '+49 30 555 0178' }],
  hospital: 'Universitätsklinikum Hamburg-Eppendorf, Zentrale Notaufnahme', language: 'Niederländisch, etwas Deutsch',
  directive: 'Ja. Kopie beim Hausarzt und im Nachttisch', dnr: 'Formular vorhanden', updatedOn: '2026-09-21',
};
const STRESS_ES = Object.assign({}, STRESS_DE, {
  lang: 'es', dnr: 'Formulario disponible', directive: 'Sí. Copia en el médico de cabecera',
  allergies: ['Penicilina (anafilaxia)', 'Ácido acetilsalicílico (crisis asmática)', 'Látex (erupción)',
              'Contraste yodado (colapso circulatorio)', 'Cacahuetes', 'Esparadrapo'],
  contacts: [{ name: 'Johanna van den Berghe-Schönfeld', relation: 'Nieta', phone: '+49 171 555 0133 12' }],
});

const BASE = {
  lang: 'en', name: 'Eleanor Hughes', dateOfBirth: '1946-03-14', bloodType: 'O+', allergies: ['Penicillin (hives)', 'Shellfish'],
  contacts: [{ name: 'Claire Hughes', relation: 'Daughter', phone: '+1 614 555 0133' }],
  hospital: 'Riverside Methodist Hospital, Columbus', updatedOn: '2026-09-21',
};

async function main() {
  const opts = args(process.argv.slice(2));
  const keys = opts.throwaway ? throwawayKeys() : realKeys();
  const [W, Z, S, A] = await Promise.all([load('wallet-pass.ts'), load('zip-store.ts'), load('pkpass-sign.ts'), load('wallet-pass-art.ts')]);
  fs.mkdirSync(opts.dir, { recursive: true });
  const index = [];
  for (const [i, c] of cases(W).entries()) {
    const serial = 'ca11b2a7-0000-4000-8000-' + String(i + 1).padStart(12, '0');
    const parsed = W.parseCardRequest(Object.assign({ serial }, c.whole || Object.assign({}, BASE, c.request || {})));
    if (!parsed.ok) throw new Error(c.key + ': ' + parsed.error);
    const pass = W.buildPassJson(parsed.value, ID);
    let images = W.passImageNames(parsed.value);
    if (c.allergyValue !== undefined) {
      pass.generic.secondaryFields = [{ key: 'allergies', label: 'ALLERGIES', value: c.allergyValue }];
      images = c.plate ? W.PASS_IMAGES : W.PASS_IMAGES.filter((n) => !n.startsWith('thumbnail'));
    }
    if (c.callValue) pass.generic.auxiliaryFields = [{ key: 'call', label: 'IN AN EMERGENCY, CALL', value: c.callValue }];
    if (!c.whole) pass.logoText = c.key;
    pass.description = 'Calibration ' + c.key;
    const files = { 'pass.json': new TextEncoder().encode(JSON.stringify(pass)) };
    for (const name of images) files[name] = Buffer.from(A.PASS_ART_BASE64[name], 'base64');
    const manifest = new TextEncoder().encode(JSON.stringify(await W.buildManifest(files)));
    const signature = S.signManifest(forge, manifest, keys);
    const pkpass = Z.zipStore([...Object.keys(files).sort().map((name) => ({ name, data: files[name] })),
                               { name: 'manifest.json', data: manifest }, { name: 'signature', data: signature }]);
    fs.writeFileSync(path.join(opts.dir, c.key + '.pkpass'), pkpass);
    const value = c.allergyValue ?? c.callValue ?? (c.whole ? c.whole.contacts[0].phone : '');
    index.push({ key: c.key, points: value ? Number(W.textWidth(value).toFixed(2)) : null, plate: images.length === 9, value });
  }
  fs.writeFileSync(path.join(opts.dir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  for (const r of index) console.log(r.key.padEnd(13), String(r.points ?? '').padStart(7), r.plate ? 'plate' : '     ', r.value.slice(0, 48));
  console.log('\n' + index.length + ' passes in ' + opts.dir + (opts.throwaway ? ' (throwaway CA: a device will refuse these)' : ''));
}

main().catch((err) => { console.error('wallet-pass-calibration: ' + err.message); process.exit(1); });
