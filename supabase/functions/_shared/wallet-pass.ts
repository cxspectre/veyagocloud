/* The Provisum emergency card as an Apple Wallet pass: what the app may send,
 * and the pass.json and manifest built from it.
 *
 * The layout ("signage"): a generic pass in the app's emergency red (#B42318), the Star of Life
 * sign plate beside the name, and the front in the order a stranger needs it: who this is, what
 * not to give, who to call. Front values are budgeted in points of SF Pro so Wallet never cuts an
 * allergen mid-word. No barcode, and nothing about resuscitation on the front: a pass is not an
 * order; on the back the DNR line is a form's status, never a bare yes or no. The back starts with
 * the whole name. Every back field names its data detectors, and dates are written so no time zone
 * can move them to the day before.
 *
 * The card lives on the person's iPhone and nowhere else. When they add it to
 * Wallet, the app sends the fields THEY chose to show to wallet-pass, which
 * builds and signs the pass and forgets it: nothing here is stored or logged.
 * So this file is strict about what it accepts — a fixed set of fields, each
 * cleaned and clipped — and the pass it builds is always the same emergency-
 * card layout, which is what keeps the endpoint from signing arbitrary passes.
 *
 * Pure and Deno/Node-neutral (Web Crypto for SHA-1), tested with node --test.
 */

export const LIMITS = {
  name: 80,
  bloodType: 8,
  item: 100,
  allergies: 20,
  medications: 30,
  conditions: 20,
  contacts: 4,
  contactName: 60,
  contactRelation: 40,
  phone: 32,
  hospital: 100,
  language: 40,
  directive: 160,
  dnr: 80,
  notes: 500,
} as const;

export type PassLanguage = 'en' | 'es' | 'de' | 'fr' | 'nl';
const LANGUAGES: PassLanguage[] = ['en', 'es', 'de', 'fr', 'nl'];

export interface EmergencyContact {
  name: string;
  relation: string;
  phone: string;
}

export interface CardRequest {
  serial: string;
  lang: PassLanguage;
  name: string;
  bloodType: string;
  dateOfBirth: string;          // YYYY-MM-DD or ''
  allergies: string[];
  medications: string[];
  conditions: string[];
  contacts: EmergencyContact[];
  hospital: string;
  language: string;
  directive: string;
  dnr: string;
  notes: string;
  /* The day the emergency card last changed (YYYY-MM-DD), for "Details as of"; '' when the app
     sends none (apps before this field), and the pass then shows the signing day. */
  updatedOn: string;
}

export type ParseResult =
  | { ok: true; value: CardRequest }
  | { ok: false; error: string; field: string };

/* C0 and C1 control characters except newline, built from code points so this
   file never contains one. */
const CONTROL_RE = new RegExp(
  '[' + String.fromCharCode(0) + '-' + String.fromCharCode(9) + String.fromCharCode(11) + '-' +
  String.fromCharCode(31) + String.fromCharCode(127) + '-' + String.fromCharCode(159) + ']', 'g');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PHONE_RE = /^[+()0-9 .\-]{3,32}$/;

/* One line: no control characters, whitespace collapsed, clipped. */
export function cleanLine(input: unknown, max: number): string {
  return String(input ?? '').replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/* Free text that may keep its line breaks (the notes). */
export function cleanText(input: unknown, max: number): string {
  return String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_RE, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function cleanList(input: unknown, maxItems: number): string[] {
  if (!Array.isArray(input)) return [];
  return input.map((v) => cleanLine(v, LIMITS.item)).filter(Boolean).slice(0, maxItems);
}

function validDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1900 && date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export function parseCardRequest(body: unknown): ParseResult {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;

  const serial = cleanLine(b.serial, 36).toLowerCase();
  if (!UUID_RE.test(serial)) return { ok: false, error: 'The card needs a valid identifier.', field: 'serial' };

  const name = cleanLine(b.name, LIMITS.name);
  if (!name) return { ok: false, error: 'The card needs a name.', field: 'name' };

  const dob = cleanLine(b.dateOfBirth, 10);
  if (dob && !validDate(dob)) return { ok: false, error: 'That date of birth does not look right.', field: 'dateOfBirth' };

  /* Clipped to the day first, so a full timestamp ("2026-10-11T08:30:00Z") still counts. */
  const updatedOn = cleanLine(b.updatedOn, 10);
  if (updatedOn && !validDate(updatedOn)) {
    return { ok: false, error: 'The card’s last-updated date does not look right.', field: 'updatedOn' };
  }

  const contacts: EmergencyContact[] = [];
  if (Array.isArray(b.contacts)) {
    for (const raw of b.contacts.slice(0, LIMITS.contacts)) {
      const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const phone = cleanLine(c.phone, LIMITS.phone);
      const contactName = cleanLine(c.name, LIMITS.contactName);
      if (!contactName && !phone) continue;
      if (phone && !PHONE_RE.test(phone)) return { ok: false, error: 'A phone number does not look right.', field: 'contacts' };
      contacts.push({ name: contactName, relation: cleanLine(c.relation, LIMITS.contactRelation), phone });
    }
  }

  return {
    ok: true,
    value: {
      serial,
      lang: LANGUAGES.includes(b.lang as PassLanguage) ? (b.lang as PassLanguage) : 'en',
      name,
      bloodType: cleanLine(b.bloodType, LIMITS.bloodType),
      dateOfBirth: dob,
      allergies: cleanList(b.allergies, LIMITS.allergies),
      medications: cleanList(b.medications, LIMITS.medications),
      conditions: cleanList(b.conditions, LIMITS.conditions),
      contacts,
      hospital: cleanLine(b.hospital, LIMITS.hospital),
      language: cleanLine(b.language, LIMITS.language),
      directive: cleanLine(b.directive, LIMITS.directive),
      dnr: cleanLine(b.dnr, LIMITS.dnr),
      notes: cleanText(b.notes, LIMITS.notes),
      updatedOn,
    },
  };
}

/* The pass speaks the language the app does. Front labels are capitals as Wallet shows them.
   The resuscitation label names the wish the same way in every country (no form of any one
   region); it only ever appears on the back, and its value is a form's status (`dnrOnFile`,
   `dnrNone`), never a bare yes or no (see dnrStatus). `nameBack` heads the back, where the whole
   name can always be read. `moreOne` is the count when exactly one is left (French: "+1 autre",
   "+2 autres"); the other languages say both the same way. */
export const LABELS: Record<PassLanguage, Record<string, string>> = {
  en: {
    logo: 'Emergency card',
    description: 'Emergency card',
    blood: 'BLOOD TYPE',
    born: 'BORN {y}',
    allergies: 'ALLERGIES',
    conditionsFront: 'CONDITIONS',
    call: 'IN AN EMERGENCY, CALL',
    callShort: 'CALL',
    phone: 'PHONE',
    hospitalFront: 'PREFERRED HOSPITAL',
    more: '+{n} more',
    moreOne: '+{n} more',
    nameBack: 'Name',
    contact: 'Emergency contact',
    allergiesBack: 'Allergies and reactions',
    dnr: 'Do not resuscitate (DNR)',
    dnrOnFile: 'Form on file',
    dnrNone: 'No form on file',
    directive: 'Advance directive',
    medications: 'Medications',
    conditions: 'Conditions',
    bornBack: 'Date of birth',
    bloodBack: 'Blood type',
    hospital: 'Preferred hospital',
    language: 'Language spoken',
    notes: 'Notes',
    asOf: 'Details as of',
    aboutLabel: 'About this card',
    about: 'Made with Provisum from what was entered in the app. Check the details with the person, or their family, whenever you can.',
  },
  es: {
    logo: 'Tarjeta de emergencia',
    description: 'Tarjeta de emergencia',
    blood: 'SANGRE',
    born: 'NACIMIENTO {y}',
    allergies: 'ALERGIAS',
    conditionsFront: 'AFECCIONES',
    call: 'EMERGENCIA: LLAMA A',
    callShort: 'LLAMAR',
    phone: 'TELÉFONO',
    hospitalFront: 'HOSPITAL PREFERIDO',
    more: '+{n} más',
    moreOne: '+{n} más',
    nameBack: 'Nombre',
    contact: 'Contacto de emergencia',
    allergiesBack: 'Alergias y reacciones',
    dnr: 'No reanimar (DNR)',
    dnrOnFile: 'Formulario disponible',
    dnrNone: 'Sin formulario',
    directive: 'Voluntades anticipadas',
    medications: 'Medicamentos',
    conditions: 'Afecciones',
    bornBack: 'Fecha de nacimiento',
    bloodBack: 'Grupo sanguíneo',
    hospital: 'Hospital preferido',
    language: 'Idioma que habla',
    notes: 'Notas',
    asOf: 'Datos al',
    aboutLabel: 'Sobre esta tarjeta',
    about: 'Hecha con Provisum a partir de lo que se anotó en la app. Confirma los datos con la persona o su familia siempre que puedas.',
  },
  /* The back is read by strangers (a paramedic, a nurse): formal where the language has it. */
  de: {
    logo: 'Notfallkarte',
    description: 'Notfallkarte',
    blood: 'BLUTGRUPPE',
    born: 'GEBOREN {y}',
    allergies: 'ALLERGIEN',
    conditionsFront: 'ERKRANKUNGEN',
    call: 'IM NOTFALL ANRUFEN',
    callShort: 'ANRUFEN',
    phone: 'TELEFON',
    hospitalFront: 'BEVORZUGTES KRANKENHAUS',
    more: '+{n} weitere',
    moreOne: '+{n} weitere',
    nameBack: 'Name',
    contact: 'Notfallkontakt',
    allergiesBack: 'Allergien und Reaktionen',
    dnr: 'Keine Wiederbelebung (DNR)',
    dnrOnFile: 'Formular vorhanden',
    dnrNone: 'Kein Formular vorhanden',
    directive: 'Patientenverfügung',
    medications: 'Medikamente',
    conditions: 'Erkrankungen',
    bornBack: 'Geburtsdatum',
    bloodBack: 'Blutgruppe',
    hospital: 'Bevorzugtes Krankenhaus',
    language: 'Gesprochene Sprache',
    notes: 'Notizen',
    asOf: 'Stand der Angaben',
    aboutLabel: 'Über diese Karte',
    about: 'Mit Provisum aus den Angaben in der App erstellt. Bitte prüfen Sie die Angaben, wann immer möglich, mit der Person oder ihrer Familie.',
  },
  fr: {
    logo: 'Carte d’urgence',
    description: 'Carte d’urgence',
    blood: 'GROUPE SANGUIN',
    born: 'NAISSANCE {y}',
    allergies: 'ALLERGIES',
    conditionsFront: 'PATHOLOGIES',
    call: 'APPELER EN URGENCE',
    callShort: 'APPELER',
    phone: 'TÉLÉPHONE',
    hospitalFront: 'HÔPITAL DE PRÉFÉRENCE',
    more: '+{n} autres',
    moreOne: '+{n} autre',
    nameBack: 'Nom',
    contact: 'Contact d’urgence',
    allergiesBack: 'Allergies et réactions',
    dnr: 'Pas de réanimation (DNR)',
    dnrOnFile: 'Formulaire existant',
    dnrNone: 'Aucun formulaire',
    directive: 'Directives anticipées',
    medications: 'Médicaments',
    conditions: 'Pathologies',
    bornBack: 'Date de naissance',
    bloodBack: 'Groupe sanguin',
    hospital: 'Hôpital de préférence',
    language: 'Langue parlée',
    notes: 'Notes',
    asOf: 'Informations à jour au',
    aboutLabel: 'À propos de cette carte',
    about: 'Créée avec Provisum à partir des informations saisies dans l’app. Vérifiez ces informations avec la personne ou sa famille dès que possible.',
  },
  nl: {
    logo: 'Noodkaart',
    description: 'Noodkaart',
    blood: 'BLOEDGROEP',
    born: 'GEBOREN {y}',
    allergies: 'ALLERGIEËN',
    conditionsFront: 'AANDOENINGEN',
    call: 'BEL IN EEN NOODGEVAL',
    callShort: 'BELLEN',
    phone: 'TELEFOON',
    hospitalFront: 'VOORKEURSZIEKENHUIS',
    more: '+{n} meer',
    moreOne: '+{n} meer',
    nameBack: 'Naam',
    contact: 'Noodcontact',
    allergiesBack: 'Allergieën en reacties',
    dnr: 'Niet reanimeren (DNR)',
    dnrOnFile: 'Formulier aanwezig',
    dnrNone: 'Geen formulier',
    directive: 'Wilsverklaring',
    medications: 'Medicijnen',
    conditions: 'Aandoeningen',
    bornBack: 'Geboortedatum',
    bloodBack: 'Bloedgroep',
    hospital: 'Voorkeursziekenhuis',
    language: 'Gesproken taal',
    notes: 'Notities',
    asOf: 'Gegevens van',
    aboutLabel: 'Over deze kaart',
    about: 'Gemaakt met Provisum op basis van wat in de app is ingevuld. Controleer de gegevens waar mogelijk met de persoon of diens familie.',
  },
};

export interface PassIdentity {
  passTypeIdentifier: string;
  teamIdentifier: string;
}

/* ---- How wide Wallet sets a value or a label ------------------------------------------------
   Measured from SF Pro (macOS SFNS.ttf, optical size 17): each character's advance width in
   points, rounded up to 0.01. VALUE17 = SF Pro Text Regular 17 pt (a field's value), LABEL11 =
   SF Pro Text Semibold 11 pt (a field's label, capitals only): ASCII, Latin-1, Latin Extended-A
   and the usual punctuation. A character not listed counts as the default, which is wider than
   any Latin letter in that style, so an unknown script is over-, never under-estimated. */
function widthTable(chars: string, widths: number[], fallback: number): { map: Map<string, number>; fallback: number } {
  const list = Array.from(chars);
  if (list.length !== widths.length) throw new Error('width table: ' + list.length + ' characters, ' + widths.length + ' widths');
  return { map: new Map(list.map((ch, i) => [ch, widths[i]] as [string, number])), fallback };
}

const VALUE17 = widthTable(
  " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~\u00a0\u00a1\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u00aa\u00ab\u00ac\u00ad\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b5\u00b6\u00b7\u00b8\u00b9\u00ba\u00bb\u00bc\u00bd\u00be\u00bf\u00c0\u00c1\u00c2\u00c3\u00c4\u00c5\u00c6\u00c7\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d0\u00d1\u00d2\u00d3\u00d4\u00d5\u00d6\u00d7\u00d8\u00d9\u00da\u00db\u00dc\u00dd\u00de\u00df\u00e0\u00e1\u00e2\u00e3\u00e4\u00e5\u00e6\u00e7\u00e8\u00e9\u00ea\u00eb\u00ec\u00ed\u00ee\u00ef\u00f0\u00f1\u00f2\u00f3\u00f4\u00f5\u00f6\u00f7\u00f8\u00f9\u00fa\u00fb\u00fc\u00fd\u00fe\u00ff\u0100\u0101\u0102\u0103\u0104\u0105\u0106\u0107\u0108\u0109\u010a\u010b\u010c\u010d\u010e\u010f\u0110\u0111\u0112\u0113\u0114\u0115\u0116\u0117\u0118\u0119\u011a\u011b\u011c\u011d\u011e\u011f\u0120\u0121\u0122\u0123\u0124\u0125\u0126\u0127\u0128\u0129\u012a\u012b\u012c\u012d\u012e\u012f\u0130\u0131\u0132\u0133\u0134\u0135\u0136\u0137\u0138\u0139\u013a\u013b\u013c\u013d\u013e\u013f\u0140\u0141\u0142\u0143\u0144\u0145\u0146\u0147\u0148\u0149\u014a\u014b\u014c\u014d\u014e\u014f\u0150\u0151\u0152\u0153\u0154\u0155\u0156\u0157\u0158\u0159\u015a\u015b\u015c\u015d\u015e\u015f\u0160\u0161\u0162\u0163\u0164\u0165\u0166\u0167\u0168\u0169\u016a\u016b\u016c\u016d\u016e\u016f\u0170\u0171\u0172\u0173\u0174\u0175\u0176\u0177\u0178\u0179\u017a\u017b\u017c\u017d\u017e\u017f\u2009\u2010\u2011\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u202f\u20ac",
  [
    4.8, 5.3, 8.1, 10.7, 10.7, 15.7, 12.1, 5.05, 6.5, 6.5, 8, 10.75, 5.05, 8, 5.05, 5.2, 10.65, 7.85, 10.25, 10.65,
    10.9, 10.55, 10.8, 9.7, 10.9, 10.8, 5.05, 5.05, 10.7, 10.65, 10.7, 8.7, 15.6, 11.45, 11.2, 12.15, 12.35, 10.15, 9.75, 12.65,
    12.65, 4.55, 9.15, 11.2, 9.7, 14.9, 12.65, 13.1, 10.8, 13.1, 11.15, 10.85, 10.8, 12.5, 11.45, 16.45, 11.5, 11.1, 11.25, 6.45,
    5.2, 6.5, 10.7, 9.9, 8.5, 9.35, 10.45, 9.5, 10.45, 9.7, 6.15, 10.4, 10, 4.2, 4.2, 9.25, 4.35, 14.8, 9.9, 10.06,
    10.4, 10.4, 6.5, 8.9, 6.15, 9.9, 9.2, 13.15, 8.9, 9.25, 9.2, 6.5, 4.45, 6.5, 10.65, 4.8, 5.3, 10.75, 10.7, 10.75,
    10.7, 4.45, 10.15, 8.5, 15.2, 6.65, 11.25, 10.7, 17, 11.75, 8.56, 8.06, 10.75, 5.75, 6, 8.5, 10.45, 10.2, 5.05, 8.5,
    4.45, 7.1, 11.25, 13.25, 13.75, 14.9, 8.7, 11.45, 11.45, 11.45, 11.45, 11.4, 11.4, 16.36, 12.2, 10.15, 10.15, 10.15, 10.15, 4.55,
    4.55, 4.55, 4.55, 12.85, 12.65, 13.1, 13.1, 13.1, 13.1, 13.1, 10.7, 13.05, 12.5, 12.5, 12.5, 12.5, 11.1, 10.65, 10.55, 9.35,
    9.35, 9.35, 9.35, 9.35, 9.35, 15.3, 9.5, 9.7, 9.7, 9.7, 9.7, 4.25, 4.25, 4.25, 4.2, 9.9, 9.9, 10.06, 10.06, 10.06,
    10.06, 10.06, 10.7, 10.06, 9.9, 9.9, 9.9, 9.9, 9.25, 10.4, 9.2, 11.5, 9.35, 11.45, 9.35, 11.45, 9.4, 12.15, 9.5, 12.15,
    9.5, 12.15, 9.56, 12.15, 9.5, 12.35, 11.95, 12.85, 10.9, 10.15, 9.7, 10.15, 9.7, 10.15, 9.7, 10.15, 9.7, 10.15, 9.7, 12.65,
    10.4, 12.65, 10.4, 12.65, 10.4, 12.65, 10.4, 12.65, 10, 13.65, 10.45, 4.55, 4.2, 4.6, 4.2, 4.55, 4.2, 4.55, 4.2, 4.6,
    4.25, 13.7, 8.4, 9.15, 4.2, 11.2, 9.25, 9.2, 9.7, 4.35, 9.7, 4.35, 9.7, 5.8, 9.7, 6.25, 9.65, 5.4, 12.65, 9.9,
    12.65, 9.9, 12.65, 9.9, 17, 12.65, 9.9, 13.1, 10.06, 13.1, 10.06, 13.1, 10.06, 19.3, 16.5, 11.15, 6.5, 11.15, 6.5, 11.15,
    6.5, 10.85, 8.9, 10.85, 8.9, 10.85, 8.9, 10.85, 8.9, 10.8, 6.15, 10.8, 6.15, 10.8, 6.6, 12.5, 9.9, 12.5, 9.9, 12.5,
    9.9, 12.5, 9.9, 12.5, 9.9, 12.5, 9.9, 16.45, 13.15, 11.1, 9.25, 11.1, 11.25, 9.2, 11.25, 9.2, 11.25, 9.2, 6.15, 2.4,
    8, 8, 9.85, 14.8, 5.05, 5.05, 7.8, 7.8, 8, 13.65, 2.4, 10.7
  ], 12);
const LABEL11 = widthTable(
  " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`{|}~\u00a0\u00a1\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u00aa\u00ab\u00ac\u00ad\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b6\u00b7\u00b8\u00b9\u00ba\u00bb\u00bc\u00bd\u00be\u00bf\u00c0\u00c1\u00c2\u00c3\u00c4\u00c5\u00c6\u00c7\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d0\u00d1\u00d2\u00d3\u00d4\u00d5\u00d6\u00d7\u00d8\u00d9\u00da\u00db\u00dc\u00dd\u00de\u00f7\u0100\u0102\u0104\u0106\u0108\u010a\u010c\u010e\u0110\u0112\u0114\u0116\u0118\u011a\u011c\u011e\u0120\u0122\u0124\u0126\u0128\u012a\u012c\u012e\u0130\u0132\u0134\u0136\u0138\u0139\u013b\u013d\u013f\u0141\u0143\u0145\u0147\u014a\u014c\u014e\u0150\u0152\u0154\u0156\u0158\u015a\u015c\u015e\u0160\u0162\u0164\u0166\u0168\u016a\u016c\u016e\u0170\u0172\u0174\u0176\u0178\u0179\u017b\u017d\u039c\u2009\u2010\u2011\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u202f\u20ac",
  [
    2.95, 3.8, 5.9, 7.2, 7.25, 10.95, 8.06, 3.6, 4.55, 4.5, 5.25, 7.25, 3.6, 5.3, 3.6, 3.55, 7.3, 5.4, 6.9, 7.2,
    7.35, 7.1, 7.35, 6.5, 7.45, 7.4, 3.6, 3.6, 7.25, 7.2, 7.25, 5.95, 10.1, 7.8, 7.45, 8.06, 8.15, 6.75, 6.45, 8.31,
    8.4, 3.25, 6.35, 7.55, 6.4, 9.85, 8.35, 8.65, 7.25, 8.65, 7.5, 7.25, 7.15, 8.25, 7.75, 10.95, 7.8, 7.55, 7.4, 4.55,
    3.55, 4.55, 7.2, 6.75, 5.5, 4.55, 3.1, 4.55, 7.2, 2.95, 3.8, 7.25, 7.2, 7.25, 7.25, 3.1, 7.1, 5.5, 9.9, 4.6,
    7.55, 7.2, 11, 7.8, 5.55, 5.3, 7.2, 4.05, 4.2, 5.5, 7.1, 3.6, 5.5, 3.2, 4.85, 7.55, 9.4, 9.75, 10.45, 5.95,
    7.8, 7.8, 7.8, 7.8, 7.8, 7.8, 10.85, 8.1, 6.75, 6.75, 6.75, 6.75, 3.25, 3.25, 3.25, 3.3, 8.45, 8.35, 8.65, 8.65,
    8.65, 8.65, 8.65, 7.2, 8.6, 8.25, 8.25, 8.25, 8.25, 7.55, 7.2, 7.25, 7.8, 7.8, 7.8, 8.06, 8.06, 8.06, 8.06, 8.15,
    8.45, 6.75, 6.75, 6.75, 6.7, 6.75, 8.31, 8.31, 8.31, 8.31, 8.4, 9.06, 3.25, 3.3, 3.3, 3.3, 3.3, 9.65, 6.35, 7.55,
    6.4, 6.4, 6.4, 6.4, 6.4, 6.35, 8.35, 8.35, 8.35, 8.35, 8.65, 8.65, 8.65, 12.45, 7.5, 7.5, 7.5, 7.25, 7.25, 7.25,
    7.25, 7.15, 7.15, 7.15, 8.25, 8.25, 8.25, 8.25, 8.25, 8.25, 10.95, 7.55, 7.6, 7.4, 7.4, 7.4, 9.85, 1.45, 5.3, 5.3,
    6.7, 9.81, 3.6, 3.6, 5.7, 5.7, 5.3, 9.9, 1.45, 7.45
  ], 9);

export function textWidth(text: string, style: 'value' | 'label' = 'value'): number {
  const table = style === 'value' ? VALUE17 : LABEL11;
  let w = 0;
  for (const ch of text) w += table.map.get(ch) ?? table.fallback;
  return w;
}

/* Room on the front, in points of VALUE17, on the narrowest iPhone (375 pt screen, 343 pt pass,
   14 pt padding): a field beside the 90 pt thumbnail, and a field across the whole pass; each
   keeps 8 pt to spare. Not yet checked on a device: before release, build the passes of
   tools/wallet-pass-calibration.js (allergy values of known width), open them on a 375 pt and a
   430 pt iPhone, and set each budget to the widest uncut value minus 4. fieldGap: between the contact's name and the number. relationMax: characters; a longer
   relation labels the number PHONE. nameMin: below this much room the name gives way and the
   number stands alone. */
export const FRONT = { besideThumbnail: 205, fullWidth: 307, fieldGap: 16, relationMax: 16, nameMin: 48 } as const;

/* The whole text if it fits `budget` points, else cut at a character with '…'. */
export function clip(text: string, budget: number): string {
  if (textWidth(text) <= budget) return text;
  const chars = Array.from(text);
  while (chars.length && textWidth(chars.join('').replace(/[\s,·]+$/, '') + '…') > budget) chars.pop();
  return chars.join('').replace(/[\s,·]+$/, '') + '…';
}

/* A place: whole; else without its trailing ', …' parts ('Riverside Methodist Hospital,
   Columbus' -> 'Riverside Methodist Hospital'); else cut with '…'. */
export function clipPlace(text: string, budget: number): string {
  const parts = text.split(',').map((p) => p.trim());
  for (let k = parts.length; k > 0; k--) {
    const t = parts.slice(0, k).join(', ');
    if (textWidth(t) <= budget) return t;
  }
  return clip(text, budget);
}

/* Lowercase words that begin a surname. A name cut right after one ('Johanna van…') reads like a
   whole name ('Johanna Van'), so the cut goes before it ('Johanna…'). */
const SURNAME_PARTICLES = new Set(['van', 'von', 'de', 'den', 'der', 'du', 'da', 'di', 'la', 'le', 'ten', 'ter',
  'del', 'des', 'dos', 'das', 'zu', 'zur', 'y']);

/* A person's name: whole if it fits `budget`; else the most whole words that fit with '…', never
   ending on a particle; a first word too wide even alone is cut at a character. */
export function clipName(name: string, budget: number): string {
  if (textWidth(name) <= budget) return name;
  const words = name.split(' ');
  for (let k = words.length - 1; k > 0; k--) {
    let end = k;
    while (end > 1 && SURNAME_PARTICLES.has(words[end - 1])) end--;
    const text = words.slice(0, end).join(' ').replace(/[\s,·\-–]+$/, '') + '…';
    if (text !== '…' && textWidth(text) <= budget) return text;
  }
  return clip(name, budget);
}

/* 'Penicillin (hives)' -> 'Penicillin'. */
export function bareItem(item: string): string {
  const m = /^(.*?)\s*\([^()]*\)\s*$/.exec(item);
  return (m && m[1].trim() ? m[1] : item).trim();
}

/* The front's one-line list, and how many items it names. The first that fits `budget`:
   1. every item with its reaction            'Latex (rash), Shellfish'
   2. every item, names only                  'Penicillin, Shellfish'
   3. the first k names + ' +N more', and when that names fewer, + ' +N'   (largest k)
   4. the first name cut with '…' + ' +N more'.
   `more` counts the rest ('+{n} more'); `moreOne` is used when exactly one is left. */
export function frontList(items: string[], budget: number, more: string, moreOne: string = more): { value: string; named: number } {
  if (!items.length) return { value: '', named: 0 };
  const full = items.join(', ');
  if (textWidth(full) <= budget) return { value: full, named: items.length };
  const names = items.map(bareItem);
  if (textWidth(names.join(', ')) <= budget) return { value: names.join(', '), named: items.length };
  const count = (rest: number) => ' ' + (rest === 1 ? moreOne : more).replace('{n}', String(rest));
  for (let k = names.length - 1; k > 0; k--) {
    const rest = names.length - k;
    for (const tail of [count(rest), ' +' + rest]) {
      const text = names.slice(0, k).join(', ') + tail;
      if (textWidth(text) <= budget) return { value: text, named: k };
    }
  }
  const tail = names.length > 1 ? count(names.length - 1) : '';
  return { value: clip(names[0], budget - textWidth(tail)) + tail, named: 1 };
}

type Field = Record<string, unknown>;

export interface FrontLayout {
  header: Field[];
  primary: Field[];
  secondary: Field[];
  auxiliary: Field[];
  /* Whether the pass carries the thumbnail (the Star of Life sign plate). */
  thumbnail: boolean;
}

/* What a stranger needs in the first seconds: who this is (and roughly how old), what not to
   give, who to call. Only what the person picked arrives here, so nothing else can show. */
export function frontLayout(card: CardRequest): FrontLayout {
  const t = LABELS[card.lang];
  const header: Field[] = card.bloodType ? [{ key: 'blood', label: t.blood, value: card.bloodType }] : [];
  const name: Field = { key: 'name', value: card.name };
  if (card.dateOfBirth) name.label = t.born.replace('{y}', card.dateOfBirth.slice(0, 4));

  const secondary: Field[] = [];
  let thumbnail = true;
  if (card.allergies.length) {
    const beside = frontList(card.allergies, FRONT.besideThumbnail, t.more, t.moreOne);
    const wide = frontList(card.allergies, FRONT.fullWidth, t.more, t.moreOne);
    // The emblem gives way when, without it, the row names more allergens.
    if (wide.named > beside.named) thumbnail = false;
    secondary.push({ key: 'allergies', label: t.allergies, value: thumbnail ? beside.value : wide.value });
  } else if (card.conditions.length) {
    secondary.push({ key: 'conditions', label: t.conditionsFront,
                     value: frontList(card.conditions, FRONT.besideThumbnail, t.more, t.moreOne).value });
  }

  const first = card.contacts.find((c) => c.phone);
  const auxiliary: Field[] = first
    ? callFields(first, card.lang)
    : card.hospital
      ? [{ key: 'hospitalFront', label: t.hospitalFront, value: clipPlace(card.hospital, FRONT.fullWidth) }]
      : [];
  return { header, primary: [name], secondary, auxiliary, thumbnail };
}

/* The call row: the name on the left, the number (never shortened) on the right under the
   relation. The name gets what the number and its label leave, cut at a whole word (clipName); a
   long call label gives way to the short one first. A contact without a name, or a number too
   long to leave the name room, is the number alone. */
function callFields(contact: EmergencyContact, lang: PassLanguage): Field[] {
  const t = LABELS[lang];
  const relation = contact.relation.trim();
  const phoneLabel = relation && Array.from(relation).length <= FRONT.relationMax
    ? relation.toLocaleUpperCase(lang) : t.phone;
  const room = FRONT.fullWidth - Math.max(textWidth(contact.phone), textWidth(phoneLabel, 'label')) - FRONT.fieldGap;
  if (!contact.name || room < FRONT.nameMin) {
    return [{ key: 'call', label: t.call, value: contact.phone }];
  }
  return [
    { key: 'call', label: textWidth(t.call, 'label') <= room ? t.call : t.callShort, value: clipName(contact.name, room) },
    { key: 'callPhone', label: phoneLabel, value: contact.phone, textAlignment: 'PKTextAlignmentRight' },
  ];
}

const NO_LINKS: string[] = [];
const PHONE_LINKS = ['PKDataDetectorTypePhoneNumber'];
const PLACE_LINKS = ['PKDataDetectorTypePhoneNumber', 'PKDataDetectorTypeAddress'];

/* Bare answers, in the five languages, any case, a full stop allowed: what apps before the form's
   status sent ("Yes", "Sí", "Nein"). */
const YES_WORDS = new Set(['yes', 'sí', 'si', 'ja', 'oui']);
const NO_WORDS = new Set(['no', 'nein', 'non', 'nee']);

/* The DNR value as a form's status. Under "Do not resuscitate (DNR)" a bare "No" or "Nein" reads
   like an order ("Keine Wiederbelebung: Nein"), so a bare yes becomes "Form on file" and a bare no
   "No form on file", in the pass's language; anything else (the app's own status text) is shown
   as sent. */
export function dnrStatus(value: string, lang: PassLanguage): string {
  const word = value.normalize('NFC').trim().replace(/\.$/, '').trim().toLocaleLowerCase(lang);
  if (YES_WORDS.has(word)) return LABELS[lang].dnrOnFile;
  if (NO_WORDS.has(word)) return LABELS[lang].dnrNone;
  return value;
}

/* Pass Details, in order: the whole name (the front may cut it), who to call, what not to give,
   wishes, then the rest. A field whose value is empty is left out. Every field names its data
   detectors (left out, Wallet turns on all of them, and a dose or a date becomes a link). Dates
   are noon UTC with ignoresTimeZone, so Wallet writes the same calendar day in every time zone,
   in the reader's own format. */
export function backFields(card: CardRequest, now: Date): Field[] {
  const t = LABELS[card.lang];
  const back: Field[] = [];
  const add = (key: string, label: string, value: string, links: string[] = NO_LINKS, extra: Field = {}) => {
    if (value) back.push({ key, label, value, dataDetectorTypes: links, ...extra });
  };
  add('nameBack', t.nameBack, card.name);
  card.contacts.forEach((c, i) => {
    add('contact' + (i + 1), c.relation ? t.contact + ' · ' + c.relation : t.contact,
        [c.name, c.phone].filter(Boolean).join('\n'), PHONE_LINKS);
  });
  add('allergiesBack', t.allergiesBack, card.allergies.join('\n'));
  add('dnr', t.dnr, card.dnr && dnrStatus(card.dnr, card.lang));
  add('directive', t.directive, card.directive);
  add('medications', t.medications, card.medications.join('\n'));
  add('conditions', t.conditions, card.conditions.join('\n'));
  if (card.dateOfBirth) {
    add('bornBack', t.bornBack, card.dateOfBirth + 'T12:00:00Z', NO_LINKS,
        { dateStyle: 'PKDateStyleLong', timeStyle: 'PKDateStyleNone', ignoresTimeZone: true });
  }
  add('bloodBack', t.bloodBack, card.bloodType);
  add('hospital', t.hospital, card.hospital, PLACE_LINKS);
  add('language', t.language, card.language);
  add('notes', t.notes, card.notes, PHONE_LINKS);
  add('asOf', t.asOf, asOfDay(card, now) + 'T12:00:00Z', NO_LINKS,
      { dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleNone', ignoresTimeZone: true });
  add('about', t.aboutLabel, t.about);
  return back;
}

const DAY_MS = 864e5;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/* "Details as of": the day the card last changed, as the app sends it. The phone's calendar may
   be a day ahead of UTC (east of Greenwich), so up to the signing day + 1 is believed; a later
   day (a clock that runs ahead) or none at all (an app from before this field) gives the signing
   day, when these details were what the app held. */
export function asOfDay(card: CardRequest, now: Date): string {
  const latest = isoDay(new Date(now.getTime() + DAY_MS));
  return card.updatedOn && card.updatedOn <= latest ? card.updatedOn : isoDay(now);
}

/* The pass. `now` is the signing time (tests pin it). There is deliberately no barcode: with a
   square code Wallet merges the secondary and auxiliary rows of a generic pass into one row and
   squeezes the allergies, and the number to call is already on the front in words. */
export function buildPassJson(card: CardRequest, id: PassIdentity, now: Date = new Date()): Record<string, unknown> {
  const t = LABELS[card.lang];
  const front = frontLayout(card);
  return {
    formatVersion: 1,
    passTypeIdentifier: id.passTypeIdentifier,
    teamIdentifier: id.teamIdentifier,
    serialNumber: card.serial,
    organizationName: 'Provisum',
    description: t.description + ': ' + card.name,
    logoText: t.logo,
    backgroundColor: 'rgb(180, 35, 24)',
    foregroundColor: 'rgb(255, 255, 255)',
    labelColor: 'rgb(255, 220, 214)',
    sharingProhibited: true,
    generic: {
      headerFields: front.header,
      primaryFields: front.primary,
      secondaryFields: front.secondary,
      auxiliaryFields: front.auxiliary,
      backFields: backFields(card, now),
    },
  };
}

/* The images this pass carries (keys of PASS_ART_BASE64): all nine, or six without the thumbnail
   when the allergies need the whole row. */
export const PASS_IMAGES = ['icon', 'logo', 'thumbnail'].flatMap((n) => [n + '.png', n + '@2x.png', n + '@3x.png']);
export function passImageNames(card: CardRequest): string[] {
  return frontLayout(card).thumbnail ? PASS_IMAGES : PASS_IMAGES.filter((n) => !n.startsWith('thumbnail'));
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* manifest.json: every file in the pass and its SHA-1, which the signature
   then covers. Keys sorted so the same pass always makes the same manifest. */
export async function buildManifest(files: Record<string, Uint8Array>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(files).sort()) out[name] = await sha1Hex(files[name]);
  return out;
}
