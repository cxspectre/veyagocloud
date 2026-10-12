/* Who a wallet-pass request counts against: the caller's IP as the edge reports it, reduced to
 * the unit one person controls. An IPv4 address is one caller. An IPv6 caller usually holds a
 * whole /64 (one home, one phone) and can pick any address in it, so the /64 is the caller;
 * otherwise rotating addresses inside it would reset the per-IP limit at will. A hosting customer
 * is often routed a /56 or a /48 (256 or 65,536 /64s), so those count too, each with its own
 * hourly limit (`quotaKeys`): one routed block can't fill the global ceiling.
 *
 * Only the salted hash of each key is ever stored (0070/0071). Pure, no imports; tested with
 * node --test (wallet-pass-flow.test.js).
 */

/** Passes an hour: one address or /64, a /56, a /48. */
export const CALLER_LIMITS = { address: 20, block56: 40, block48: 80 } as const;

/** The client IP from the edge's own headers only: Cloudflare's cf-connecting-ip, else the LAST
    x-forwarded-for hop (the one the edge appended; earlier hops are whatever the caller sent). */
export function clientIp(headers: { get(name: string): string | null }): string {
  const xff = (headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return headers.get('cf-connecting-ip')?.trim() || xff[xff.length - 1] || 'unknown';
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

function ipv4(text: string): string | null {
  const m = IPV4_RE.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts.join('.') : null;
}

/* The eight 16-bit groups of an IPv6 address (an IPv4 tail as in ::ffff:203.0.113.7 included). */
function ipv6Groups(text: string): number[] | null {
  let address = text.toLowerCase();
  const lastColon = address.lastIndexOf(':');
  const embedded = ipv4(address.slice(lastColon + 1));
  if (embedded) {
    const [a, b, c, d] = embedded.split('.').map(Number);
    address = address.slice(0, lastColon + 1) + (a * 256 + b).toString(16) + ':' + (c * 256 + d).toString(16);
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const read = (s: string) => (s === '' ? [] : s.split(':'));
  const head = read(halves[0]);
  const rest = halves.length === 2 ? read(halves[1]) : [];
  if (![...head, ...rest].every((g) => HEX_GROUP_RE.test(g))) return null;
  const known = head.length + rest.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  return [...head, ...new Array(8 - known).fill('0'), ...rest].map((g) => parseInt(g, 16));
}

/* An IPv4 address as text, or the eight groups of an IPv6 one, or null when unreadable. */
function parse(ip: string): { v4: string } | { v6: number[] } | null {
  const text = ip.trim().replace(/%.*$/, '');
  const v4 = ipv4(text);
  if (v4) return { v4 };
  if (!text.includes(':')) return null;
  const groups = ipv6Groups(text);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return { v4: [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.') };
  }
  return { v6: groups };
}

const hex = (groups: number[]) => groups.map((g) => g.toString(16)).join(':');

/** "203.0.113.7" for IPv4 (also when written as ::ffff:203.0.113.7), "2001:db8:1:2::/64" for
    IPv6, "unknown" for anything else (all unreadable callers then share one limit). */
export function quotaKey(ip: string): string {
  const parsed = parse(ip);
  if (!parsed) return 'unknown';
  if ('v4' in parsed) return parsed.v4;
  return hex(parsed.v6.slice(0, 4)) + '::/64';
}

/** Every unit the request counts against, each with its hourly limit: the address (or /64), and
    for IPv6 also the /56 and the /48 it sits in. All of them must have room. */
export function quotaKeys(ip: string): { key: string; limit: number }[] {
  const parsed = parse(ip);
  if (!parsed) return [{ key: 'unknown', limit: CALLER_LIMITS.address }];
  if ('v4' in parsed) return [{ key: parsed.v4, limit: CALLER_LIMITS.address }];
  const g = parsed.v6;
  return [
    { key: hex(g.slice(0, 4)) + '::/64', limit: CALLER_LIMITS.address },
    { key: hex([g[0], g[1], g[2], g[3] & 0xff00]) + '::/56', limit: CALLER_LIMITS.block56 },
    { key: hex(g.slice(0, 3)) + '::/48', limit: CALLER_LIMITS.block48 },
  ];
}
