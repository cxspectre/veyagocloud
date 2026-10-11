/* A zip writer that stores files without compressing them.
 *
 * A Wallet pass (.pkpass) is a zip of a handful of small files: pass.json,
 * manifest.json, the signature and a few PNGs. Wallet reads stored (method 0)
 * entries happily, and the PNGs are already compressed, so deflate would buy
 * nothing but a dependency. This is the whole format we need: local headers,
 * the data, a central directory and its end record, with CRC-32 per file.
 *
 * Pure and Deno/Node-neutral (only Uint8Array, DataView, TextEncoder), so the
 * same file runs in the Edge Function and in `node --test`.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/* A fixed timestamp (1 January 2026, 00:00) so the same pass contents always
   zip to the same bytes; Wallet ignores entry times. */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

export function zipStore(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const names = entries.map((e) => encoder.encode(e.name));
  const seen = new Set<string>();
  entries.forEach((e) => {
    if (!e.name || e.name.startsWith('/') || e.name.includes('..')) throw new Error('bad entry name: ' + e.name);
    if (seen.has(e.name)) throw new Error('duplicate entry: ' + e.name);
    seen.add(e.name);
  });

  const localSize = entries.reduce((sum, e, i) => sum + 30 + names[i].length + e.data.length, 0);
  const centralSize = entries.reduce((sum, _e, i) => sum + 46 + names[i].length, 0);
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  const offsets: number[] = [];
  const crcs: number[] = [];
  let p = 0;

  entries.forEach((e, i) => {
    const crc = crc32(e.data);
    crcs.push(crc);
    offsets.push(p);
    view.setUint32(p, 0x04034b50, true);         // local file header signature
    view.setUint16(p + 4, 20, true);             // version needed: 2.0
    view.setUint16(p + 6, 0x0800, true);         // flags: names are UTF-8
    view.setUint16(p + 8, 0, true);              // method: stored
    view.setUint16(p + 10, DOS_TIME, true);
    view.setUint16(p + 12, DOS_DATE, true);
    view.setUint32(p + 14, crc, true);
    view.setUint32(p + 18, e.data.length, true); // compressed size
    view.setUint32(p + 22, e.data.length, true); // uncompressed size
    view.setUint16(p + 26, names[i].length, true);
    view.setUint16(p + 28, 0, true);             // extra field length
    out.set(names[i], p + 30);
    out.set(e.data, p + 30 + names[i].length);
    p += 30 + names[i].length + e.data.length;
  });

  const centralStart = p;
  entries.forEach((e, i) => {
    view.setUint32(p, 0x02014b50, true);         // central directory signature
    view.setUint16(p + 4, 20, true);             // version made by
    view.setUint16(p + 6, 20, true);             // version needed
    view.setUint16(p + 8, 0x0800, true);
    view.setUint16(p + 10, 0, true);
    view.setUint16(p + 12, DOS_TIME, true);
    view.setUint16(p + 14, DOS_DATE, true);
    view.setUint32(p + 16, crcs[i], true);
    view.setUint32(p + 20, e.data.length, true);
    view.setUint32(p + 24, e.data.length, true);
    view.setUint16(p + 28, names[i].length, true);
    view.setUint16(p + 30, 0, true);             // extra
    view.setUint16(p + 32, 0, true);             // comment
    view.setUint16(p + 34, 0, true);             // disk number
    view.setUint16(p + 36, 0, true);             // internal attributes
    view.setUint32(p + 38, 0, true);             // external attributes
    view.setUint32(p + 42, offsets[i], true);
    out.set(names[i], p + 46);
    p += 46 + names[i].length;
  });

  view.setUint32(p, 0x06054b50, true);           // end of central directory
  view.setUint16(p + 4, 0, true);
  view.setUint16(p + 6, 0, true);
  view.setUint16(p + 8, entries.length, true);
  view.setUint16(p + 10, entries.length, true);
  view.setUint32(p + 12, p - centralStart, true);
  view.setUint32(p + 16, centralStart, true);
  view.setUint16(p + 20, 0, true);
  return out;
}
