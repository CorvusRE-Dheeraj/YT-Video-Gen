import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { StudioError } from '@studio/shared';

/**
 * SSRF protection for user-configured outbound HTTP requests (HTTP Request node).
 * - https only (http allowed only when explicitly enabled for development)
 * - default ports only
 * - every resolved address must be public (blocks loopback, private, link-local,
 *   CGNAT, multicast, metadata endpoints and IPv6 equivalents)
 * - redirects are followed manually and re-validated on every hop
 * Residual risk: DNS rebinding between validation and connection is mitigated
 * by re-validating each hop but not fully eliminated; run workers in a network
 * segment without access to internal services for defence in depth.
 */

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower) || lower.startsWith('64:ff9b:') || lower.startsWith('2001:db8');
  }
  return true;
}

export async function assertPublicUrl(raw: string, opts: { allowHttp?: boolean } = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StudioError('validation', 'Invalid URL');
  }
  if (url.protocol !== 'https:' && !(opts.allowHttp && url.protocol === 'http:')) {
    throw new StudioError('validation', 'Only https:// URLs are allowed');
  }
  if (url.username || url.password) throw new StudioError('validation', 'Credentials in URLs are not allowed');
  if (url.port && url.port !== '443' && url.port !== '80') throw new StudioError('validation', 'Non-standard ports are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) {
    throw new StudioError('validation', 'Internal hostnames are not allowed');
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (addresses.length === 0) throw new StudioError('validation', `Could not resolve ${host}`);
  for (const a of addresses) {
    if (isPrivateAddress(a.address)) throw new StudioError('validation', 'Requests to private or internal network addresses are blocked');
  }
  return url;
}

export async function safeFetch(
  raw: string,
  init: RequestInit & { timeoutMs: number; maxBytes?: number },
  opts: { allowHttp?: boolean; maxRedirects?: number } = {},
): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }> {
  let current = raw;
  const maxRedirects = opts.maxRedirects ?? 3;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current, opts);
    const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, url).toString();
      continue;
    }
    const maxBytes = init.maxBytes ?? 1_000_000;
    const buf = Buffer.from(await res.arrayBuffer());
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (!/set-cookie|authorization/i.test(k)) headers[k] = v;
    });
    return { status: res.status, headers, body: buf.subarray(0, maxBytes).toString('utf8'), url: url.toString() };
  }
  throw new StudioError('validation', 'Too many redirects');
}
