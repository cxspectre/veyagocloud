/* Tests for the Wallet pass pieces: _shared/wallet-pass.ts (what the app may
   send, the pass it becomes), _shared/wallet-pass-art.ts (the images),
   _shared/zip-store.ts and _shared/pkpass-sign.ts. The last test builds a whole
   .pkpass with a throwaway CA and checks it the way Wallet would: the zip opens,
   every manifest hash matches, and the signature verifies over manifest.json
   with the intermediate included. */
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

let W, Z, S, A;
test.before(async () => {
  [W, Z, S, A] = await Promise.all([load('wallet-pass.ts'), load('zip-store.ts'), load('pkpass-sign.ts'),
                                    load('wallet-pass-art.ts')]);
});

const SERIAL = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ID = { passTypeIdentifier: 'pass.app.veyago.Provisum.emergency', teamIdentifier: 'BGDHS535L3' };
const NOW = new Date('2026-10-11T23:30:00Z');
const LANGS = ['en', 'es', 'de', 'fr', 'nl'];
const card = (extra) => W.parseCardRequest(Object.assign({ serial: SERIAL, name: 'Eleanor Hughes' }, extra || {}));
const value = (extra) => {
  const r = card(extra);
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
};

/* The sample person: every field the app can send. */
const ELEANOR = {
  dateOfBirth: '1946-03-14', bloodType: 'O+', allergies: ['Penicillin (hives)', 'Shellfish'],
  contacts: [{ name: 'Claire Hughes', relation: 'Daughter', phone: '+1 614 555 0133' },
             { name: 'David Hughes', relation: 'Son', phone: '+1 614 555 0178' }],
  medications: ['Eliquis 5 mg, twice a day'], conditions: ['Atrial fibrillation'],
  hospital: 'Riverside Methodist Hospital, Columbus', language: 'English',
  directive: 'Yes. Blue folder in the hall closet', dnr: 'No form on file', notes: 'Call 614 555 0100 first',
  updatedOn: '2026-09-21',
};
/* The harder German sample: three long allergies, +49 numbers. */
const GERMAN = Object.assign({}, ELEANOR, {
  lang: 'de', bloodType: '0+',
  allergies: ['Penicillin (Nesselsucht)', 'Acetylsalicylsäure (Atemnot)', 'Kontrastmittel mit Jod (Kreislaufkollaps)'],
  contacts: [{ name: 'Claire Hughes', relation: 'Tochter', phone: '+49 151 2345 0133' },
             { name: 'David Hughes', relation: 'Sohn', phone: '+49 30 5550 1780' }],
  hospital: 'Charité – Campus Virchow-Klinikum, Berlin', dnr: 'Kein Formular vorhanden', directive: 'Ja. Blauer Ordner im Flurschrank',
});
const pass = (extra) => W.buildPassJson(value(Object.assign({}, ELEANOR, extra || {})), ID, NOW);
const FRONT_AREAS = ['headerFields', 'primaryFields', 'secondaryFields', 'auxiliaryFields'];
const frontFields = (p) => FRONT_AREAS.flatMap((area) => p.generic[area]);

/* ---- What the app may send -------------------------------------------------------------- */

test('a minimal card is accepted, everything else empty', () => {
  const r = card();
  assert.equal(r.ok, true);
  assert.equal(r.value.lang, 'en');
  assert.deepEqual(r.value.allergies, []);
  assert.equal(r.value.notes, '');
  assert.equal(r.value.updatedOn, '');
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

test('the new updatedOn field: a day, clipped to the day, refused when it is not a date', () => {
  assert.equal(value({ updatedOn: '2026-09-21' }).updatedOn, '2026-09-21');
  assert.equal(value({ updatedOn: ' 2026-09-21T23:59:59+02:00 ' }).updatedOn, '2026-09-21', 'a timestamp counts as its day');
  assert.equal(value({ updatedOn: '' }).updatedOn, '');
  assert.equal(value({ updatedOn: null }).updatedOn, '');
  for (const bad of ['yesterday', '2026-02-30', '21.09.2026', '1850-01-01', 20260921]) {
    const r = card({ updatedOn: bad });
    assert.equal(r.ok, false, String(bad));
    assert.equal(r.field, 'updatedOn', String(bad));
  }
});

/* ---- The front ------------------------------------------------------------------------------ */

test('style, colours and the fields of the front, area by area and in order', () => {
  const p = pass();
  assert.equal(p.formatVersion, 1);
  assert.equal(p.serialNumber, SERIAL);
  assert.equal(p.organizationName, 'Provisum');
  assert.equal(p.description, 'Emergency card: Eleanor Hughes');
  assert.equal(p.logoText, 'Emergency card');
  assert.equal(p.sharingProhibited, true);
  assert.equal(p.backgroundColor, 'rgb(180, 35, 24)');
  assert.equal(p.foregroundColor, 'rgb(255, 255, 255)');
  assert.equal(p.labelColor, 'rgb(255, 220, 214)');
  for (const style of ['boardingPass', 'coupon', 'eventTicket', 'storeCard']) assert.equal(p[style], undefined, style);
  for (const key of ['webServiceURL', 'authenticationToken', 'locations', 'relevantDate']) assert.equal(p[key], undefined, key);
  assert.deepStrictEqual(p.generic.headerFields, [{ key: 'blood', label: 'BLOOD TYPE', value: 'O+' }]);
  assert.deepStrictEqual(p.generic.primaryFields, [{ key: 'name', label: 'BORN 1946', value: 'Eleanor Hughes' }]);
  assert.deepStrictEqual(p.generic.secondaryFields, [{ key: 'allergies', label: 'ALLERGIES', value: 'Penicillin, Shellfish' }]);
  assert.deepStrictEqual(p.generic.auxiliaryFields, [
    { key: 'call', label: 'IN AN EMERGENCY, CALL', value: 'Claire Hughes' },
    { key: 'callPhone', label: 'DAUGHTER', value: '+1 614 555 0133', textAlignment: 'PKTextAlignmentRight' },
  ]);
  assert.deepStrictEqual(W.passImageNames(value(ELEANOR)), W.PASS_IMAGES, 'the sign plate is on this pass');
});

test('no date of birth: the name has no label (never a wasted NAME)', () => {
  assert.deepStrictEqual(pass({ dateOfBirth: '' }).generic.primaryFields, [{ key: 'name', value: 'Eleanor Hughes' }]);
});

test('the allergy line: reactions when they fit, then names, then +N; the emblem gives way for more names', () => {
  const short = W.frontLayout(value({ allergies: ['Latex (rash)', 'Shellfish'] }));
  assert.equal(short.secondary[0].value, 'Latex (rash), Shellfish');
  assert.equal(short.thumbnail, true);
  assert.equal(W.frontLayout(value({ allergies: ['Penicillin (hives)', 'Shellfish'] })).secondary[0].value,
               'Penicillin, Shellfish', 'with "(hives)" the line is wider than the room beside the plate');

  const de = W.frontLayout(value(GERMAN));
  assert.deepStrictEqual(de.secondary, [{ key: 'allergies', label: 'ALLERGIEN', value: 'Penicillin, Acetylsalicylsäure +1' }]);
  assert.equal(de.thumbnail, false);
  assert.deepStrictEqual(W.passImageNames(value(GERMAN)), ['icon.png', 'icon@2x.png', 'icon@3x.png', 'logo.png', 'logo@2x.png', 'logo@3x.png']);
  assert.deepStrictEqual(de.auxiliary, [
    { key: 'call', label: 'IM NOTFALL ANRUFEN', value: 'Claire Hughes' },
    { key: 'callPhone', label: 'TOCHTER', value: '+49 151 2345 0133', textAlignment: 'PKTextAlignmentRight' },
  ]);
});

test('long allergy lists: every value fits its room, names the most it can, and counts the rest', () => {
  const lists = [
    ['Penicillin', 'Latex', 'Sulfa', 'Codeine', 'Iodine', 'Peanuts', 'Eggs', 'Bees'],
    Array.from({ length: 20 }, (_, i) => 'Allergen number ' + (i + 1) + ' (reaction)'),
    Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i).repeat(100)),
    ['W'.repeat(100)],
  ];
  for (const lang of LANGS) {
    for (const allergies of lists) {
      const f = W.frontLayout(value({ lang, allergies }));
      const v = f.secondary[0].value;
      const room = f.thumbnail ? W.FRONT.besideThumbnail : W.FRONT.fullWidth;
      assert.ok(W.textWidth(v) <= room, lang + ': ' + v + ' is ' + W.textWidth(v) + ' pt, room ' + room);
      const t = W.LABELS[lang];
      const listed = W.frontList(allergies, room, t.more, t.moreOne);
      assert.equal(listed.value, v);
      if (listed.named < allergies.length) {
        const rest = allergies.length - listed.named;
        const words = (rest === 1 ? t.moreOne : t.more).replace('{n}', String(rest));
        assert.ok(v.endsWith(' ' + words) || v.endsWith(' +' + rest), lang + ': ' + v);
      }
    }
  }
  const eight = W.frontLayout(value({ allergies: lists[0] }));
  assert.equal(W.frontList(lists[0], W.FRONT.besideThumbnail, '+{n} more').value, 'Penicillin, Latex, Sulfa +5');
  assert.equal(eight.secondary[0].value, 'Penicillin, Latex, Sulfa, Codeine +4', 'the short count when the long one would name fewer');
  assert.equal(eight.thumbnail, false, 'without the plate the row names more allergens');
  const huge = W.frontList(lists[2], W.FRONT.besideThumbnail, '+{n} more');
  assert.equal(huge.named, 1);
  assert.match(huge.value, /^A+… \+19 more$/, 'one allergen cut with "…", the rest counted');
  assert.deepStrictEqual(W.frontList([], 205, '+{n} more'), { value: '', named: 0 });
});

test('the count agrees with its number: French says "+1 autre" and "+2 autres"', () => {
  const fr = W.LABELS.fr;
  const conditions = (list) => W.frontLayout(value({ lang: 'fr', conditions: list })).secondary[0].value;
  const oneShort = ['Fibrillation auriculaire', 'Diabète de type 2'];
  assert.equal(W.frontList(oneShort, W.FRONT.fullWidth, fr.more, fr.moreOne).value, 'Fibrillation auriculaire +1 autre');
  assert.equal(conditions(oneShort), 'Fibrillation auriculaire +1', 'beside the plate only the bare count fits, never "+1 autres"');
  assert.equal(conditions(['Asthme', 'Diabète de type 2 insulinodépendant']), 'Asthme +1 autre');
  assert.equal(conditions(['Asthme', 'Diabète de type 2', 'Hypothyroïdie', 'Arthrose']), 'Asthme +3 autres');
  assert.equal(W.frontList(['Asthme', 'Diabète de type 2', 'Hypothyroïdie', 'Arthrose'], W.FRONT.fullWidth, fr.more, fr.moreOne).value,
               'Asthme, Diabète de type 2 +2 autres');
  assert.equal(W.frontList(['A'.repeat(60), 'Latex'], 205, fr.more, fr.moreOne).value.endsWith(' +1 autre'), true, 'cut first name');
  for (const lang of LANGS) {
    for (const list of [oneShort, ['Asthme', 'Diabète de type 2 insulinodépendant'], Array.from({ length: 6 }, (_, i) => 'Allergène ' + i)]) {
      assert.doesNotMatch(W.frontLayout(value({ lang, allergies: list })).secondary[0].value, /\+1 autres/, lang);
    }
  }
  for (const lang of ['en', 'es', 'de', 'nl']) {
    assert.equal(W.LABELS[lang].moreOne, W.LABELS[lang].more, lang + ' says one and many the same way');
  }
  assert.equal(W.frontLayout(value({ conditions: ['Asthma', 'Type 2 diabetes, insulin-dependent'] })).secondary[0].value, 'Asthma +1 more');
});

test('no allergies: conditions take the row; no contact: the hospital takes the call row; empty: nothing', () => {
  const f = W.frontLayout(value({ conditions: ['Atrial fibrillation', 'Type 2 diabetes'],
                                  hospital: 'Riverside Methodist Hospital, Columbus' }));
  assert.deepStrictEqual(f.secondary, [{ key: 'conditions', label: 'CONDITIONS', value: 'Atrial fibrillation +1 more' }]);
  assert.deepStrictEqual(f.auxiliary, [{ key: 'hospitalFront', label: 'PREFERRED HOSPITAL', value: 'Riverside Methodist Hospital' }]);
  assert.equal(f.thumbnail, true, 'conditions keep the sign plate');
  const noPhone = W.frontLayout(value({ contacts: [{ name: 'No number', relation: 'Neighbour' }], hospital: 'St Mary' }));
  assert.deepStrictEqual(noPhone.auxiliary, [{ key: 'hospitalFront', label: 'PREFERRED HOSPITAL', value: 'St Mary' }],
                         'a contact without a number cannot be called from the front');
});

test('empty fields are left out, never shown as blanks or "None"', () => {
  const p = W.buildPassJson(value(), ID, NOW);
  assert.deepStrictEqual(p.generic.headerFields, []);
  assert.deepStrictEqual(p.generic.primaryFields, [{ key: 'name', value: 'Eleanor Hughes' }]);
  assert.deepStrictEqual(p.generic.secondaryFields, []);
  assert.deepStrictEqual(p.generic.auxiliaryFields, []);
  assert.deepStrictEqual(p.generic.backFields.map((f) => f.key), ['nameBack', 'asOf', 'about']);
  for (const lang of LANGS) {
    for (const extra of [{}, ELEANOR, { allergies: ['Latex'] }, { contacts: [{ name: '', phone: '112' }] }]) {
      const all = Object.values(W.buildPassJson(value(Object.assign({}, extra, { lang })), ID, NOW).generic).flat();
      for (const f of all) {
        assert.equal(typeof f.value, 'string', lang + ' ' + f.key);
        assert.ok(f.value.trim().length > 0, lang + ' ' + f.key + ' is empty');
        assert.doesNotMatch(f.value, /^(none|null|undefined|n\/a)$/i, lang + ' ' + f.key);
      }
    }
  }
});

test('the call row: the label shortens beside a long number; a long relation labels it PHONE; no name, the number alone', () => {
  const f = W.frontLayout(value({ contacts: [{ name: 'Claire Hughes', relation: 'Granddaughter-in-law', phone: '+49 151 2345 0133' }] }));
  assert.equal(f.auxiliary[0].label, 'CALL');
  assert.equal(f.auxiliary[1].label, 'PHONE');
  const nameless = W.frontLayout(value({ contacts: [{ name: '', relation: 'Son', phone: '+1 614 555 0178' }] }));
  assert.deepStrictEqual(nameless.auxiliary, [{ key: 'call', label: 'IN AN EMERGENCY, CALL', value: '+1 614 555 0178' }]);
  const longest = '+'.padEnd(W.LIMITS.phone, '9');
  const crowded = W.frontLayout(value({ contacts: [{ name: 'Claire Hughes', relation: 'Daughter', phone: longest }] }));
  assert.deepStrictEqual(crowded.auxiliary, [{ key: 'call', label: 'IN AN EMERGENCY, CALL', value: longest }],
                         'a number with no room beside it stands alone, never cut');
  const longName = W.frontLayout(value({ contacts: [{ name: 'Maximiliane Alexandra von Hohenstein-Waldburg', relation: 'Tochter', phone: '+49 151 2345 0133' }] }));
  assert.equal(longName.auxiliary[0].value, 'Maximiliane…', 'cut at a whole word ("Maximiliane A…" would read as an initial)');
  assert.equal(longName.auxiliary[1].value, '+49 151 2345 0133', 'the number is never shortened');
  const room = W.FRONT.fullWidth - W.textWidth('+49 151 2345 0133') - W.FRONT.fieldGap;
  assert.ok(W.textWidth(longName.auxiliary[0].value) <= room);
});

test('the call row cuts a name at a whole word, never right after "van", "von", "de"…', () => {
  /* "Johanna van…" reads like a whole name ("Johanna Van"); "Johanna…" is plainly cut. */
  const call = (name, phone) => W.frontLayout(value({ lang: 'de', contacts: [{ name, relation: 'Enkelin', phone }] })).auxiliary[0].value;
  assert.equal(call('Johanna van den Berghe-Schönfeld', '+49 171 555 0133 12'), 'Johanna…');
  assert.equal(call('María de la Cruz Fernández-Villanueva', '+49 171 555 0133 12'), 'María…');
  assert.equal(call('Claire Hughes', '+49 171 555 0133 12'), 'Claire Hughes', 'a name that fits is whole');
  assert.equal(W.clipName('Ludwig van Beethoven', W.textWidth('Ludwig van Bee')), 'Ludwig…');
  assert.equal(W.clipName('Anna Maria von Stein', W.textWidth('Anna Maria von St')), 'Anna Maria…');
  assert.equal(W.clipName('Pieter Van Dijk', W.textWidth('Pieter Van Di')), 'Pieter Van…', 'a capital "Van" is part of the surname as written');
  assert.equal(W.clipName('Wolfeschlegelsteinhausenberger Hubert', 100), W.clip('Wolfeschlegelsteinhausenberger Hubert', 100),
               'a first word too wide even alone is cut at a character');
  for (const lang of LANGS) {
    for (const name of ['Johanna van den Berghe-Schönfeld', 'Jean-Baptiste de la Fontaine du Bois', 'Anna ter Horst van der Veen']) {
      for (const phone of ['+49 171 555 0133 12', '+33 6 55 50 01 33', '+1 614 555 0133']) {
        const aux = W.frontLayout(value({ lang, contacts: [{ name, relation: 'Enkelin', phone }] })).auxiliary;
        const room = W.FRONT.fullWidth - Math.max(W.textWidth(phone), W.textWidth('ENKELIN', 'label')) - W.FRONT.fieldGap;
        assert.ok(W.textWidth(aux[0].value) <= room, lang + ': ' + aux[0].value);
        assert.doesNotMatch(aux[0].value, /\b(van|von|de|den|der|du|da|di|la|le|ten|ter)…$/, lang + ': ' + aux[0].value);
        assert.equal(aux[1].value, phone);
      }
    }
  }
});

test('every call label fits beside a 17-character number in every language', () => {
  for (const lang of LANGS) {
    const room = W.FRONT.fullWidth - W.textWidth('+33 6 55 50 01 33') - W.FRONT.fieldGap;
    assert.ok(W.textWidth(W.LABELS[lang].call, 'label') <= room, lang);
  }
});

test('no QR code and no barcode on any pass', () => {
  for (const lang of LANGS) {
    for (const extra of [{}, ELEANOR, GERMAN, { contacts: [{ name: 'Claire', phone: '+1 614 555 0133' }] }]) {
      const p = W.buildPassJson(value(Object.assign({}, extra, { lang })), ID, NOW);
      assert.equal(p.barcode, undefined);
      assert.equal(p.barcodes, undefined);
      assert.doesNotMatch(JSON.stringify(p), /PKBarcodeFormat|barcode|tel:/i, lang);
    }
  }
});

/* Every bare answer an app has sent or could send, in the five languages and any case. */
const YES = ['Yes', 'yes', 'YES', 'Yes.', 'Sí', 'sí', 'SÍ', 'Si', 'si', 'Ja', 'ja', 'JA', 'Oui', 'oui'];
const NO = ['No', 'no', 'NO', 'No.', 'Nein', 'nein', 'NEIN', 'Non', 'non', 'Nee', 'nee'];
const BARE = /^(yes|no|sí|si|ja|nein|oui|non|nee)$/i;

test('DNR only ever on the back, never on the front', () => {
  for (const lang of LANGS) {
    for (const dnr of [...YES, ...NO, 'No form on file', W.LABELS[lang].dnrOnFile]) {
      const p = W.buildPassJson(value(Object.assign({}, ELEANOR, { lang, dnr })), ID, NOW);
      const front = JSON.stringify(frontFields(p)) + p.logoText + p.description;
      assert.doesNotMatch(front, /dnr|resuscit|reanim|wiederbeleb|réanimation|formular|form on file|formulaire|formulier/i, lang);
      assert.ok(!frontFields(p).some((f) => f.value === dnr), lang + ': the answer is not on the front');
      const back = p.generic.backFields.find((f) => f.key === 'dnr');
      assert.equal(back.label, W.LABELS[lang].dnr);
      assert.deepStrictEqual(back.dataDetectorTypes, []);
    }
  }
  const sparse = W.frontLayout(value({ dnr: 'Form on file' }));
  assert.deepStrictEqual([sparse.header, sparse.secondary, sparse.auxiliary], [[], [], []], 'a DNR answer alone puts nothing on the front');
});

test('the DNR line is never a bare yes or no in any language: it says whether a form is on file', () => {
  /* Under "Do not resuscitate (DNR)", "No" (or the German double negative "Keine Wiederbelebung
     (DNR): Nein") reads like an order on a phone. The app before the form's status sent exactly that. */
  for (const lang of LANGS) {
    const t = W.LABELS[lang];
    for (const dnr of [...YES, ...NO]) {
      const back = W.buildPassJson(value({ lang, dnr }), ID, NOW).generic.backFields.find((f) => f.key === 'dnr');
      assert.doesNotMatch(back.value, BARE, lang + ': "' + dnr + '" reached the pass bare');
      assert.equal(back.value, YES.includes(dnr) ? t.dnrOnFile : t.dnrNone, lang + ': ' + dnr);
    }
    assert.doesNotMatch(t.dnrOnFile, BARE);
    assert.doesNotMatch(t.dnrNone, BARE);
  }
  /* The app's own status text, and anything else, is shown as sent. */
  assert.equal(W.dnrStatus('Kein Formular vorhanden', 'de'), 'Kein Formular vorhanden');
  assert.equal(W.dnrStatus('Form on file', 'de'), 'Form on file');
  assert.equal(W.dnrStatus('Yes, in the blue folder', 'en'), 'Yes, in the blue folder');
  assert.equal(W.dnrStatus('Nono', 'en'), 'Nono');
  assert.equal(W.dnrStatus('Sí', 'es'), W.LABELS.es.dnrOnFile, 'a decomposed accent is the same word');
  assert.equal(pass({ dnr: '' }).generic.backFields.find((f) => f.key === 'dnr'), undefined, 'no answer, no line');
});

test('the back starts with the whole name, which the front may cut', () => {
  const long = 'Maria-Theresia van den Berghe-Schönfeld';
  for (const lang of LANGS) {
    for (const extra of [{}, ELEANOR, { name: long }]) {
      const p = W.buildPassJson(value(Object.assign({}, extra, { lang })), ID, NOW);
      const first = p.generic.backFields[0];
      assert.deepStrictEqual(first, { key: 'nameBack', label: W.LABELS[lang].nameBack, value: p.generic.primaryFields[0].value,
                                      dataDetectorTypes: [] }, lang);
    }
  }
  assert.equal(W.buildPassJson(value({ name: long }), ID, NOW).generic.backFields[0].value, long);
});

/* ---- The back ------------------------------------------------------------------------------- */

test('the back: the name, then contacts, explicit detectors everywhere, the date of birth cannot slip a day', () => {
  const back = pass().generic.backFields;
  assert.deepStrictEqual(back.map((f) => f.key), ['nameBack', 'contact1', 'contact2', 'allergiesBack', 'dnr', 'directive',
    'medications', 'conditions', 'bornBack', 'bloodBack', 'hospital', 'language', 'notes', 'asOf', 'about']);
  assert.deepStrictEqual(back[1], { key: 'contact1', label: 'Emergency contact · Daughter', value: 'Claire Hughes\n+1 614 555 0133',
                                    dataDetectorTypes: ['PKDataDetectorTypePhoneNumber'] });
  assert.deepStrictEqual(back.find((f) => f.key === 'allergiesBack').value, 'Penicillin (hives)\nShellfish');
  assert.equal(back.find((f) => f.key === 'dnr').value, 'No form on file');
  const detectors = Object.fromEntries(back.map((f) => [f.key, f.dataDetectorTypes]));
  assert.deepStrictEqual(detectors, {
    nameBack: [], contact1: ['PKDataDetectorTypePhoneNumber'], contact2: ['PKDataDetectorTypePhoneNumber'], allergiesBack: [], dnr: [],
    directive: [], medications: [], conditions: [], bornBack: [], bloodBack: [],
    hospital: ['PKDataDetectorTypePhoneNumber', 'PKDataDetectorTypeAddress'], language: [],
    notes: ['PKDataDetectorTypePhoneNumber'], asOf: [], about: [],
  });
  const born = back.find((f) => f.key === 'bornBack');
  assert.deepStrictEqual([born.value, born.dateStyle, born.timeStyle, born.ignoresTimeZone],
                         ['1946-03-14T12:00:00Z', 'PKDateStyleLong', 'PKDateStyleNone', true]);
  /* Noon UTC is still the 14th from UTC-12 to UTC+11 even without ignoresTimeZone; ignoresTimeZone
     (Wallet writes the date in the zone it was given) covers UTC+12 to UTC+14. */
  for (let offset = -12; offset <= 11; offset++) {
    assert.equal(new Date(Date.parse(born.value) + offset * 36e5).getUTCDate(), 14, 'UTC' + offset);
  }
  assert.equal(back.find((f) => f.key === 'about').label, 'About this card');
  const noRelation = pass({ contacts: [{ name: 'Claire Hughes', phone: '+1 614 555 0133' }] }).generic.backFields[1];
  assert.equal(noRelation.label, 'Emergency contact');
});

test('Details as of: the day the app sends; the signing day when it sends none or one too far ahead', () => {
  const asOf = (extra, now) => W.buildPassJson(value(Object.assign({}, ELEANOR, extra)), ID, now || NOW)
    .generic.backFields.find((f) => f.key === 'asOf');
  assert.deepStrictEqual(asOf({}), { key: 'asOf', label: 'Details as of', value: '2026-09-21T12:00:00Z', dataDetectorTypes: [],
                                     dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleNone', ignoresTimeZone: true });
  assert.equal(asOf({ updatedOn: undefined }).value, '2026-10-11T12:00:00Z', 'an app that sends no date gets the signing day');
  assert.equal(asOf({ updatedOn: '2026-10-12' }).value, '2026-10-12T12:00:00Z', 'a phone east of UTC may already be on the next day');
  assert.equal(asOf({ updatedOn: '2027-01-01' }).value, '2026-10-11T12:00:00Z', 'a clock that runs ahead is not believed');
  assert.equal(asOf({ updatedOn: '2019-05-02' }).value, '2019-05-02T12:00:00Z');
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(W.buildPassJson(value(), ID).generic.backFields.find((f) => f.key === 'asOf').value, today + 'T12:00:00Z',
               'without a pinned time the signing day is today');
  const legacy = Object.assign({}, ELEANOR);
  delete legacy.updatedOn;
  assert.deepStrictEqual(frontFields(pass(legacy)), frontFields(pass()), 'the date never changes the front');
});

/* ---- The contract with the app ---------------------------------------------------------------- */

/* The body Provisum sends, byte for byte: WalletPassRequest.encoded() (sorted keys, absent fields
   left out) for the default person in ProvisumTests/WalletPassRequestTests.swift, the card last
   saved on Sep 21, 2026. The same file is in the app (ProvisumTests/Fixtures/wallet-pass-request.json),
   whose test checks encoded() against it byte for byte, so a change to what the app sends fails
   there until both copies change. The day goes as `updatedOn`, the only name this service reads;
   under any other name it would be dropped like any unknown key, and the pass would show the
   signing day instead. */
const APP_BODY = fs.readFileSync(path.join(__dirname, 'wallet-pass-request.fixture.json'), 'utf8');

test('the contract: every key the app sends is read, and its day reaches "Details as of"', () => {
  assert.ok(!APP_BODY.endsWith('\n'), 'the fixture is the encoded body exactly, with no newline added');
  const body = JSON.parse(APP_BODY);
  const parsed = W.parseCardRequest(body);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const read = Object.keys(parsed.value);
  for (const key of Object.keys(body)) assert.ok(read.includes(key), 'the app sends "' + key + '", which this service never reads');
  for (const c of body.contacts) assert.deepStrictEqual(Object.keys(c).sort(), Object.keys(parsed.value.contacts[0]).sort());

  const p = W.buildPassJson(parsed.value, ID, NOW);
  const asOf = p.generic.backFields.find((f) => f.key === 'asOf');
  assert.equal(asOf.value, '2026-09-21T12:00:00Z', 'the day the card changed, not the signing day (Oct 11)');
  assert.deepStrictEqual(p.generic.primaryFields, [{ key: 'name', value: 'Eleanor Hughes' }]);
  assert.deepStrictEqual(p.generic.secondaryFields, [{ key: 'allergies', label: 'ALLERGIES', value: 'Penicillin, Shellfish' }]);
  assert.deepStrictEqual(p.generic.auxiliaryFields.map((f) => f.value), ['David Hughes', '(614) 555-0133']);

  /* The same body with the day under another name: this is what the test above guards against. */
  const renamed = Object.assign({}, body, { updated: body.updatedOn });
  delete renamed.updatedOn;
  const ignored = W.buildPassJson(W.parseCardRequest(renamed).value, ID, NOW).generic.backFields.find((f) => f.key === 'asOf');
  assert.equal(ignored.value, '2026-10-11T12:00:00Z');
});

/* ---- Labels ----------------------------------------------------------------------------------- */

const SPEC_LABELS = {
  logo: ['Emergency card', 'Tarjeta de emergencia', 'Notfallkarte', 'Carte d’urgence', 'Noodkaart'],
  blood: ['BLOOD TYPE', 'SANGRE', 'BLUTGRUPPE', 'GROUPE SANGUIN', 'BLOEDGROEP'],
  born: ['BORN {y}', 'NACIMIENTO {y}', 'GEBOREN {y}', 'NAISSANCE {y}', 'GEBOREN {y}'],
  allergies: ['ALLERGIES', 'ALERGIAS', 'ALLERGIEN', 'ALLERGIES', 'ALLERGIEËN'],
  conditionsFront: ['CONDITIONS', 'AFECCIONES', 'ERKRANKUNGEN', 'PATHOLOGIES', 'AANDOENINGEN'],
  call: ['IN AN EMERGENCY, CALL', 'EMERGENCIA: LLAMA A', 'IM NOTFALL ANRUFEN', 'APPELER EN URGENCE', 'BEL IN EEN NOODGEVAL'],
  callShort: ['CALL', 'LLAMAR', 'ANRUFEN', 'APPELER', 'BELLEN'],
  phone: ['PHONE', 'TELÉFONO', 'TELEFON', 'TÉLÉPHONE', 'TELEFOON'],
  hospitalFront: ['PREFERRED HOSPITAL', 'HOSPITAL PREFERIDO', 'BEVORZUGTES KRANKENHAUS', 'HÔPITAL DE PRÉFÉRENCE', 'VOORKEURSZIEKENHUIS'],
  more: ['+{n} more', '+{n} más', '+{n} weitere', '+{n} autres', '+{n} meer'],
  moreOne: ['+{n} more', '+{n} más', '+{n} weitere', '+{n} autre', '+{n} meer'],
  nameBack: ['Name', 'Nombre', 'Name', 'Nom', 'Naam'],
  contact: ['Emergency contact', 'Contacto de emergencia', 'Notfallkontakt', 'Contact d’urgence', 'Noodcontact'],
  allergiesBack: ['Allergies and reactions', 'Alergias y reacciones', 'Allergien und Reaktionen', 'Allergies et réactions', 'Allergieën en reacties'],
  dnr: ['Do not resuscitate (DNR)', 'No reanimar (DNR)', 'Keine Wiederbelebung (DNR)', 'Pas de réanimation (DNR)', 'Niet reanimeren (DNR)'],
  /* The app's own status strings (Localizable.xcstrings), word for word. */
  dnrOnFile: ['Form on file', 'Formulario disponible', 'Formular vorhanden', 'Formulaire existant', 'Formulier aanwezig'],
  dnrNone: ['No form on file', 'Sin formulario', 'Kein Formular vorhanden', 'Aucun formulaire', 'Geen formulier'],
  directive: ['Advance directive', 'Voluntades anticipadas', 'Patientenverfügung', 'Directives anticipées', 'Wilsverklaring'],
  medications: ['Medications', 'Medicamentos', 'Medikamente', 'Médicaments', 'Medicijnen'],
  conditions: ['Conditions', 'Afecciones', 'Erkrankungen', 'Pathologies', 'Aandoeningen'],
  bornBack: ['Date of birth', 'Fecha de nacimiento', 'Geburtsdatum', 'Date de naissance', 'Geboortedatum'],
  bloodBack: ['Blood type', 'Grupo sanguíneo', 'Blutgruppe', 'Groupe sanguin', 'Bloedgroep'],
  hospital: ['Preferred hospital', 'Hospital preferido', 'Bevorzugtes Krankenhaus', 'Hôpital de préférence', 'Voorkeursziekenhuis'],
  language: ['Language spoken', 'Idioma que habla', 'Gesprochene Sprache', 'Langue parlée', 'Gesproken taal'],
  notes: ['Notes', 'Notas', 'Notizen', 'Notes', 'Notities'],
  asOf: ['Details as of', 'Datos al', 'Stand der Angaben', 'Informations à jour au', 'Gegevens van'],
  aboutLabel: ['About this card', 'Sobre esta tarjeta', 'Über diese Karte', 'À propos de cette carte', 'Over deze kaart'],
  about: [
    'Made with Provisum from what was entered in the app. Check the details with the person, or their family, whenever you can.',
    'Hecha con Provisum a partir de lo que se anotó en la app. Confirma los datos con la persona o su familia siempre que puedas.',
    'Mit Provisum aus den Angaben in der App erstellt. Bitte prüfen Sie die Angaben, wann immer möglich, mit der Person oder ihrer Familie.',
    'Créée avec Provisum à partir des informations saisies dans l’app. Vérifiez ces informations avec la personne ou sa famille dès que possible.',
    'Gemaakt met Provisum op basis van wat in de app is ingevuld. Controleer de gegevens waar mogelijk met de persoon of diens familie.',
  ],
};

test('labels per language, exactly as designed, and every language has every key', () => {
  const keys = Object.keys(W.LABELS.en).sort();
  assert.deepStrictEqual(keys, Object.keys(SPEC_LABELS).concat('description').sort());
  LANGS.forEach((lang, i) => {
    assert.deepStrictEqual(Object.keys(W.LABELS[lang]).sort(), keys, lang + ' has every label');
    for (const [key, values] of Object.entries(SPEC_LABELS)) assert.equal(W.LABELS[lang][key], values[i], lang + '.' + key);
    assert.equal(W.LABELS[lang].description, W.LABELS[lang].logo, lang);
  });
});

test('the labels reach the pass in each language', () => {
  LANGS.forEach((lang) => {
    const t = W.LABELS[lang];
    const p = W.buildPassJson(value(Object.assign({}, ELEANOR, { lang })), ID, NOW);
    assert.equal(p.logoText, t.logo);
    assert.equal(p.description, t.description + ': Eleanor Hughes');
    assert.equal(p.generic.headerFields[0].label, t.blood);
    assert.equal(p.generic.primaryFields[0].label, t.born.replace('{y}', '1946'));
    assert.equal(p.generic.secondaryFields[0].label, t.allergies);
    assert.equal(p.generic.auxiliaryFields[0].label, t.call);
    const back = Object.fromEntries(p.generic.backFields.map((f) => [f.key, f.label]));
    assert.deepStrictEqual(back, {
      nameBack: t.nameBack, contact1: t.contact + ' · Daughter', contact2: t.contact + ' · Son', allergiesBack: t.allergiesBack, dnr: t.dnr,
      directive: t.directive, medications: t.medications, conditions: t.conditions, bornBack: t.bornBack,
      bloodBack: t.bloodBack, hospital: t.hospital, language: t.language, notes: t.notes, asOf: t.asOf, about: t.aboutLabel,
    }, lang);
  });
  assert.equal(pass({ lang: 'es' }).generic.headerFields[0].label, 'SANGRE', 'Spanish keeps the whole card name beside a short blood label');
});

test('no label in any language names a regional form', () => {
  for (const lang of LANGS) {
    for (const [key, label] of Object.entries(W.LABELS[lang])) assert.doesNotMatch(label, /POLST|MOLST|POST\b/, lang + '.' + key);
  }
});

/* ---- The art ---------------------------------------------------------------------------------- */

const pngSize = (bytes) => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];

test('the art: nine PNGs at PassKit sizes; six without the sign plate', () => {
  assert.deepStrictEqual(Object.keys(A.PASS_ART_BASE64).sort(), W.PASS_IMAGES.slice().sort());
  const want = { icon: 29, logo: 30, thumbnail: 90 };
  for (const name of W.PASS_IMAGES) {
    const bytes = Buffer.from(A.PASS_ART_BASE64[name], 'base64');
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', name);
    const scale = name.includes('@3x') ? 3 : name.includes('@2x') ? 2 : 1;
    const side = want[name.split(/[@.]/)[0]] * scale;
    assert.deepStrictEqual(pngSize(bytes), [side, side], name);
  }
  assert.equal(W.passImageNames(value(GERMAN)).length, 6);
  assert.ok(W.passImageNames(value(GERMAN)).every((n) => !n.startsWith('thumbnail')));
});

/* ---- Manifest, zip, signature ----------------------------------------------------------------- */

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
  /* Built the way wallet-pass/index.ts builds it: pass.json and the images its layout needs. */
  const parsed = value(ELEANOR);
  const files = { 'pass.json': new TextEncoder().encode(JSON.stringify(W.buildPassJson(parsed, ID))) };
  for (const name of W.passImageNames(parsed)) files[name] = Buffer.from(A.PASS_ART_BASE64[name], 'base64');
  assert.equal(Object.keys(files).length, 10);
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
    assert.deepStrictEqual(Object.keys(listed).sort(), Object.keys(files).sort());
    for (const name of Object.keys(files)) {
      assert.equal(listed[name], crypto.createHash('sha1').update(out(name)).digest('hex'), name);
    }
    const passJson = JSON.parse(out('pass.json'));
    assert.equal(passJson.generic.secondaryFields[0].value, 'Penicillin, Shellfish');
    assert.equal(passJson.barcodes, undefined);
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
