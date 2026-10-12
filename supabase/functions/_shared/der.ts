/* A small DER reader: just enough ASN.1 to read the certificates in an Apple App Attest
 * attestation, and nothing more. Every length is checked against the bytes it claims, so a
 * malformed certificate is a DerError, never a read past the end or a silent misreading.
 *
 * Pure, no imports, Deno/Node-neutral; tested with node --test (app-attest.test.js).
 */

export class DerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DerError';
  }
}

/** One element: its tag, its contents, and where it sits in the bytes it was read from. */
export interface Tlv {
  tag: number;
  end: number;          // offset just past the element, in the buffer it was read from
  value: Uint8Array;    // the contents
  raw: Uint8Array;      // the whole element, tag and length included (what a signature covers)
}

export const TAG = {
  boolean: 0x01, integer: 0x02, bitString: 0x03, octetString: 0x04, oid: 0x06,
  utcTime: 0x17, generalizedTime: 0x18, sequence: 0x30,
} as const;

/* Lengths up to 4 bytes are plenty for a certificate; indefinite lengths are not DER. */
export function readTlv(buf: Uint8Array, offset = 0): Tlv {
  if (offset + 2 > buf.length) throw new DerError('truncated');
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) throw new DerError('multi-byte tag');
  let length = buf[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4) throw new DerError('length');
    if (offset + 2 + count > buf.length) throw new DerError('truncated');
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + buf[offset + 2 + i];
    header += count;
  }
  const end = offset + header + length;
  if (end > buf.length) throw new DerError('truncated');
  return { tag, end, value: buf.subarray(offset + header, end), raw: buf.subarray(offset, end) };
}

/** An element that must have this tag. */
export function expectTlv(buf: Uint8Array, offset: number, tag: number): Tlv {
  const t = readTlv(buf, offset);
  if (t.tag !== tag) throw new DerError('expected tag ' + tag + ', found ' + t.tag);
  return t;
}

/** The elements inside a constructed one (a SEQUENCE, a SET, an explicit tag). */
export function readChildren(parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let at = 0;
  while (at < parent.value.length) {
    const child = readTlv(parent.value, at);
    out.push(child);
    at = child.end;
  }
  return out;
}

/** "1.2.840.10045.4.3.2" from an OBJECT IDENTIFIER's contents. */
export function oidString(value: Uint8Array): string {
  if (value.length === 0 || (value[value.length - 1] & 0x80)) throw new DerError('oid');
  const arcs: number[] = [];
  let n = 0;
  for (const byte of value) {
    n = n * 128 + (byte & 0x7f);
    if (n > Number.MAX_SAFE_INTEGER) throw new DerError('oid');
    if (!(byte & 0x80)) {
      if (arcs.length === 0) arcs.push(n < 40 ? 0 : n < 80 ? 1 : 2, n < 80 ? n % 40 : n - 80);
      else arcs.push(n);
      n = 0;
    }
  }
  return arcs.join('.');
}

const UTC_RE = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/;
const GENERALIZED_RE = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/;

/** A certificate's UTCTime (years 1950–2049) or GeneralizedTime, which must be a real moment. */
export function readTime(t: Tlv): Date {
  const text = new TextDecoder().decode(t.value);
  const m = t.tag === TAG.utcTime ? UTC_RE.exec(text) : t.tag === TAG.generalizedTime ? GENERALIZED_RE.exec(text) : null;
  if (!m) throw new DerError('time');
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const year = t.tag === TAG.utcTime ? (y < 50 ? 2000 + y : 1900 + y) : y;
  const date = new Date(Date.UTC(year, mo - 1, d, h, mi, s));
  const same = date.getUTCFullYear() === year && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d &&
    date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === s;
  if (!same) throw new DerError('time');
  return date;
}

/* An INTEGER's magnitude without its sign padding, left-padded to `size` bytes. */
function fixedWidth(value: Uint8Array, size: number): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const digits = value.subarray(start);
  if (digits.length > size) throw new DerError('integer too long');
  const out = new Uint8Array(size);
  out.set(digits, size - digits.length);
  return out;
}

/** An ECDSA signature as DER (SEQUENCE { r, s }) becomes r ‖ s, the form Web Crypto verifies. */
export function ecdsaSignatureToRaw(der: Uint8Array, size: number): Uint8Array {
  const sig = expectTlv(der, 0, TAG.sequence);
  if (sig.end !== der.length) throw new DerError('signature');
  const parts = readChildren(sig);
  if (parts.length !== 2 || parts.some((p) => p.tag !== TAG.integer)) throw new DerError('signature');
  const out = new Uint8Array(size * 2);
  out.set(fixedWidth(parts[0].value, size), 0);
  out.set(fixedWidth(parts[1].value, size), size);
  return out;
}

/** The DER bytes inside a PEM block. */
export function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
