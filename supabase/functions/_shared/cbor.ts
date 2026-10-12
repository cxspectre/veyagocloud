/* A strict CBOR reader for App Attest's attestation and assertion objects (RFC 8949): unsigned and
 * negative integers, byte and text strings, arrays, maps, true, false and null, all with definite
 * lengths. Anything else (indefinite lengths, tags, floats, trailing bytes, bad UTF-8, nesting
 * deeper than an attestation needs) is a CborError, so a crafted object cannot be read two ways.
 *
 * Maps come back as Map, because COSE keys are integers. Pure, no imports; tested with
 * node --test (app-attest.test.js).
 */

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborError';
  }
}

const MAX_DEPTH = 16;
const utf8 = new TextDecoder('utf-8', { fatal: true });

interface Cursor {
  buf: Uint8Array;
  at: number;
}

function take(c: Cursor, n: number): Uint8Array {
  if (n > c.buf.length - c.at) throw new CborError('truncated');
  const out = c.buf.subarray(c.at, c.at + n);
  c.at += n;
  return out;
}

/* The argument after the initial byte: the value itself below 24, else 1, 2, 4 or 8 more bytes. */
function argument(c: Cursor, info: number): number {
  if (info < 24) return info;
  const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
  if (!size) throw new CborError(info === 31 ? 'indefinite length' : 'reserved');
  let n = 0;
  for (const byte of take(c, size)) n = n * 256 + byte;
  if (n > Number.MAX_SAFE_INTEGER) throw new CborError('integer too large');
  return n;
}

function item(c: Cursor, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new CborError('too deep');
  const initial = take(c, 1)[0];
  const major = initial >> 5;
  const info = initial & 0x1f;
  if (major === 7) {
    if (info === 20) return false;
    if (info === 21) return true;
    if (info === 22) return null;
    throw new CborError('unsupported simple value');
  }
  if (major === 6) throw new CborError('tags are not supported');
  const n = argument(c, info);
  switch (major) {
    case 0: return n;
    case 1: return -1 - n;
    case 2: return take(c, n).slice();
    case 3:
      try {
        return utf8.decode(take(c, n));
      } catch (err) {
        if (err instanceof CborError) throw err;
        throw new CborError('text is not UTF-8');
      }
    case 4: {
      if (n > c.buf.length - c.at) throw new CborError('truncated');
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(item(c, depth + 1));
      return out;
    }
    default: {
      if (n > c.buf.length - c.at) throw new CborError('truncated');
      const out = new Map<unknown, unknown>();
      for (let i = 0; i < n; i++) {
        const key = item(c, depth + 1);
        if (out.has(key)) throw new CborError('repeated key');
        out.set(key, item(c, depth + 1));
      }
      return out;
    }
  }
}

/** The one value in `bytes`, which must be nothing but that value. */
export function decodeCbor(bytes: Uint8Array): unknown {
  const c: Cursor = { buf: bytes, at: 0 };
  const value = item(c, 0);
  if (c.at !== bytes.length) throw new CborError('trailing bytes');
  return value;
}
