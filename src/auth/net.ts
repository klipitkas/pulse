import { BlockList, isIP } from 'node:net';

/**
 * Trusted reverse proxies (TRUSTED_PROXIES): a list of IPs and CIDRs, IPv4 and IPv6. Matching is on
 * the TCP peer address, never on a header the client could set.
 */
export class TrustList {
  readonly #list = new BlockList();
  readonly entries: readonly string[];

  constructor(entries: readonly string[]) {
    this.entries = entries;
    for (const raw of entries) {
      const [addr, bits, extra] = raw.split('/');
      const ip = normalizeIp(addr ?? '');
      const family = isIP(ip);
      if (!family || extra !== undefined) throw new Error(`TRUSTED_PROXIES: "${raw}" is not an IP address or CIDR`);
      const type = family === 4 ? 'ipv4' : 'ipv6';
      if (bits === undefined) {
        this.#list.addAddress(ip, type);
        continue;
      }
      const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
      if (!(prefix >= 0 && prefix <= (family === 4 ? 32 : 128))) throw new Error(`TRUSTED_PROXIES: "${raw}" has an invalid prefix length`);
      this.#list.addSubnet(ip, prefix, type);
    }
  }

  /** Parse "10.0.0.1, 172.16.0.0/12, ::1" (empty entries ignored). */
  static parse(value: string): TrustList {
    return new TrustList(
      value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }

  has(address: string | undefined): boolean {
    if (!address) return false;
    const ip = normalizeIp(address);
    const family = isIP(ip);
    if (!family) return false;
    return this.#list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
  }

  get size(): number {
    return this.entries.length;
  }
}

/** "::ffff:10.0.0.1" (how a dual-stack socket reports IPv4 peers) → "10.0.0.1"; strips an IPv6 zone. */
export function normalizeIp(address: string): string {
  let a = address.trim();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  return mapped ? mapped[1]! : a;
}

/**
 * The client address: the TCP peer, unless that peer is a trusted proxy, in which case the rightmost
 * X-Forwarded-For hop that isn't itself trusted (the leftmost entries are client-controlled).
 */
export function clientIp(peer: string | undefined, forwardedFor: string | undefined, trusted: TrustList | undefined): string {
  const p = peer ? normalizeIp(peer) : 'unknown';
  if (!trusted || !forwardedFor || !trusted.has(p)) return p;
  const hops = forwardedFor
    .split(',')
    .map((h) => normalizeIp(h))
    .filter((h) => isIP(h));
  for (let i = hops.length - 1; i >= 0; i--) if (!trusted.has(hops[i])) return hops[i]!;
  return hops[0] ?? p;
}

/** Whether HOST only listens on the loopback interface. */
export function isLoopbackHost(host: string): boolean {
  const h = normalizeIp(host.toLowerCase());
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}
