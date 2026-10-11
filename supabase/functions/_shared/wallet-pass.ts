/* The Provisum emergency card as an Apple Wallet pass: what the app may send,
 * and the pass.json and manifest built from it.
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
    },
  };
}

/* The pass speaks the language the app does. */
export const LABELS: Record<PassLanguage, Record<string, string>> = {
  en: {
    logo: 'Emergency card',
    description: 'Emergency card',
    name: 'NAME',
    blood: 'BLOOD TYPE',
    allergies: 'ALLERGIES',
    call: 'IN AN EMERGENCY, CALL',
    born: 'Date of birth',
    allergiesBack: 'Allergies',
    medications: 'Medications',
    conditions: 'Conditions',
    contacts: 'Emergency contacts',
    hospital: 'Preferred hospital',
    language: 'Language',
    directive: 'Advance directive',
    dnr: 'DNR',
    notes: 'Notes',
    more: '+{n} more on the back',
    about: 'Made with Provisum from what was entered in the app. Check the details with the person, or their family, whenever you can.',
  },
  es: {
    logo: 'Tarjeta de emergencia',
    description: 'Tarjeta de emergencia',
    name: 'NOMBRE',
    blood: 'GRUPO SANGUÍNEO',
    allergies: 'ALERGIAS',
    call: 'EN UNA EMERGENCIA, LLAMA A',
    born: 'Fecha de nacimiento',
    allergiesBack: 'Alergias',
    medications: 'Medicamentos',
    conditions: 'Afecciones',
    contacts: 'Contactos de emergencia',
    hospital: 'Hospital preferido',
    language: 'Idioma',
    directive: 'Voluntades anticipadas',
    dnr: 'No reanimar',
    notes: 'Notas',
    more: '+{n} más al dorso',
    about: 'Hecha con Provisum a partir de lo que se anotó en la app. Confirma los datos con la persona o su familia siempre que puedas.',
  },
  /* The back is read by strangers (a paramedic, a nurse): formal where the language has it. */
  de: {
    logo: 'Notfallkarte',
    description: 'Notfallkarte',
    name: 'NAME',
    blood: 'BLUTGRUPPE',
    allergies: 'ALLERGIEN',
    call: 'IM NOTFALL ANRUFEN',
    born: 'Geburtsdatum',
    allergiesBack: 'Allergien',
    medications: 'Medikamente',
    conditions: 'Erkrankungen',
    contacts: 'Notfallkontakte',
    hospital: 'Bevorzugtes Krankenhaus',
    language: 'Sprache',
    directive: 'Patientenverfügung',
    dnr: 'Keine Wiederbelebung',
    notes: 'Notizen',
    more: '+{n} weitere auf der Rückseite',
    about: 'Mit Provisum aus den Angaben in der App erstellt. Bitte prüfen Sie die Angaben, wann immer möglich, mit der Person oder ihrer Familie.',
  },
  fr: {
    logo: 'Carte d’urgence',
    description: 'Carte d’urgence',
    name: 'NOM',
    blood: 'GROUPE SANGUIN',
    allergies: 'ALLERGIES',
    call: 'EN CAS D’URGENCE, APPELER',
    born: 'Date de naissance',
    allergiesBack: 'Allergies',
    medications: 'Médicaments',
    conditions: 'Pathologies',
    contacts: 'Contacts d’urgence',
    hospital: 'Hôpital de préférence',
    language: 'Langue',
    directive: 'Directives anticipées',
    dnr: 'Pas de réanimation',
    notes: 'Notes',
    more: '+{n} au verso',
    about: 'Créée avec Provisum à partir des informations saisies dans l’app. Vérifiez ces informations avec la personne ou sa famille dès que possible.',
  },
  nl: {
    logo: 'Noodkaart',
    description: 'Noodkaart',
    name: 'NAAM',
    blood: 'BLOEDGROEP',
    allergies: 'ALLERGIEËN',
    call: 'BEL IN EEN NOODGEVAL',
    born: 'Geboortedatum',
    allergiesBack: 'Allergieën',
    medications: 'Medicijnen',
    conditions: 'Aandoeningen',
    contacts: 'Noodcontacten',
    hospital: 'Voorkeursziekenhuis',
    language: 'Taal',
    directive: 'Wilsverklaring',
    dnr: 'Niet reanimeren',
    notes: 'Notities',
    more: '+{n} meer op de achterkant',
    about: 'Gemaakt met Provisum op basis van wat in de app is ingevuld. Controleer de gegevens waar mogelijk met de persoon of diens familie.',
  },
};

export interface PassIdentity {
  passTypeIdentifier: string;
  teamIdentifier: string;
}

function contactLine(c: EmergencyContact): string {
  const who = [c.name, c.relation ? '(' + c.relation + ')' : ''].filter(Boolean).join(' ');
  return [who, c.phone].filter(Boolean).join(' · ');
}

/* The front shows what a stranger needs in the first seconds; the back holds
   the rest. Empty fields are left out, never shown as blanks. */
export function buildPassJson(card: CardRequest, id: PassIdentity): Record<string, unknown> {
  const t = LABELS[card.lang];
  const header = card.bloodType ? [{ key: 'blood', label: t.blood, value: card.bloodType }] : [];

  const secondary: Record<string, unknown>[] = [];
  if (card.allergies.length) {
    const shown = card.allergies.slice(0, 3).join(', ');
    const rest = card.allergies.length - 3;
    secondary.push({
      key: 'allergies',
      label: t.allergies,
      value: rest > 0 ? shown + ' ' + t.more.replace('{n}', String(rest)) : shown,
    });
  }

  const auxiliary: Record<string, unknown>[] = [];
  const first = card.contacts.find((c) => c.phone);
  if (first) auxiliary.push({ key: 'call', label: t.call, value: contactLine(first) });

  const back: Record<string, unknown>[] = [];
  const addBack = (key: string, label: string, value: string) => {
    if (value) back.push({ key, label, value, dataDetectorTypes: ['PKDataDetectorTypePhoneNumber'] });
  };
  addBack('born', t.born, card.dateOfBirth);
  addBack('allergiesBack', t.allergiesBack, card.allergies.join('\n'));
  addBack('medications', t.medications, card.medications.join('\n'));
  addBack('conditions', t.conditions, card.conditions.join('\n'));
  addBack('contacts', t.contacts, card.contacts.map(contactLine).join('\n'));
  addBack('hospital', t.hospital, card.hospital);
  addBack('language', t.language, card.language);
  addBack('directive', t.directive, card.directive);
  addBack('dnr', t.dnr, card.dnr);
  addBack('notes', t.notes, card.notes);
  back.push({ key: 'about', label: 'Provisum', value: t.about });

  return {
    formatVersion: 1,
    passTypeIdentifier: id.passTypeIdentifier,
    teamIdentifier: id.teamIdentifier,
    serialNumber: card.serial,
    organizationName: 'Provisum',
    description: t.description + ': ' + card.name,
    logoText: t.logo,
    foregroundColor: 'rgb(255, 255, 255)',
    labelColor: 'rgb(255, 222, 226)',
    backgroundColor: 'rgb(190, 30, 55)',
    sharingProhibited: true,
    generic: {
      headerFields: header,
      primaryFields: [{ key: 'name', label: t.name, value: card.name }],
      secondaryFields: secondary,
      auxiliaryFields: auxiliary,
      backFields: back,
    },
  };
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
