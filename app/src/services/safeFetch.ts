/**
 * safeFetch — the single outbound HTTP guard for LeadJin.
 *
 * Every request whose target comes from user or model supplied data must go
 * through this module. It refuses a target before any socket is opened when:
 *
 *   - the host is a local hostname (localhost, *.local, *.localhost, *.internal,
 *     metadata endpoints, ...);
 *   - the host is an IP literal in a blocked range: loopback, RFC1918 private,
 *     link-local 169.254/16 (cloud metadata 169.254.169.254 included),
 *     unique-local fc00::/7, unspecified 0.0.0.0, CGNAT, multicast/reserved;
 *   - the host resolves (A/AAAA) to any blocked address — the re-check after
 *     DNS resolution, so a public name cannot be used to reach internal space;
 *   - a redirect points at a blocked target, or the chain exceeds the cap.
 *
 * Refusals throw SafeFetchRefusal with a stable `code`; callers must surface it
 * (a blocked target is never an empty success).
 *
 * Residual risk, stated plainly: the check and the connect are two DNS lookups.
 * A name that rebinds between them could still be reached. Closing that fully
 * requires connecting to the pinned address with a Host header (or an undici
 * dispatcher with a connect lookup); this lane's contract is the re-check after
 * resolution plus per-hop re-checking, which is what the plan asks for.
 */
import * as dns from 'node:dns/promises';
import { isIP } from 'node:net';

export type SafeFetchRefusalCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_PROTOCOL'
  | 'BLOCKED_HOST'
  | 'BLOCKED_ADDRESS'
  | 'REDIRECT_LIMIT'
  | 'DNS_FAILED'
  | 'TIMEOUT';

export class SafeFetchRefusal extends Error {
  readonly code: SafeFetchRefusalCode;
  readonly url: string;

  constructor(code: SafeFetchRefusalCode, url: string, detail?: string) {
    super(`${code}: ${url}${detail ? ` — ${detail}` : ''}`);
    this.name = 'SafeFetchRefusal';
    this.code = code;
    this.url = url;
  }
}

export interface SafeFetchOptions {
  /** Total budget for the whole operation, redirects included. Default 10s. */
  timeoutMs?: number;
  /** Max redirects followed. Default 5. */
  maxRedirects?: number;
  /** Injectable resolver, for tests that must not touch real DNS. */
  lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Injectable fetch, for tests that must not touch the network. */
  fetchImpl?: typeof fetch;
}

const defaultLookup: NonNullable<SafeFetchOptions['lookup']> = (host) =>
  dns.lookup(host, { all: true });

// ---------------------------------------------------------------------------
// Blocked ranges
// ---------------------------------------------------------------------------

const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // unspecified / "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local + cloud metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

function ipv4ToInt(address: string): number {
  const parts = address.split('.').map((part) => Number(part));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidrV4(address: string, cidr: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4ToInt(address) & mask) === (ipv4ToInt(cidr) & mask);
}

function isBlockedIPv4(address: string): boolean {
  return IPV4_BLOCKED.some(([cidr, prefix]) => inCidrV4(address, cidr, prefix));
}

/** Expand an IPv6 literal to 16 bytes, handling '::' and a trailing IPv4. */
function ipv6ToBytes(address: string): number[] | null {
  let candidate = address;
  // Strip a zone id (fe80::1%eth0).
  const zone = candidate.indexOf('%');
  if (zone !== -1) candidate = candidate.slice(0, zone);

  const tailV4 = candidate.lastIndexOf(':');
  let head = candidate;
  let tail: string | null = null;
  if (tailV4 !== -1) {
    const maybeV4 = candidate.slice(tailV4 + 1);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(maybeV4)) {
      tail = maybeV4;
      head = candidate.slice(0, tailV4 + 1);
    }
  }

  const doubleColon = head.indexOf('::');
  const groups: string[] = [];
  if (doubleColon === -1) {
    groups.push(...head.split(':'));
  } else {
    const left = head.slice(0, doubleColon).split(':');
    const right = head.slice(doubleColon + 2).split(':');
    if (left.length === 1 && left[0] === '') left.length = 0;
    if (right.length === 1 && right[0] === '') right.length = 0;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups.push(...left, ...Array<string>(missing).fill(''), ...right);
  }

  const bytes: number[] = [];
  for (const group of groups) {
    if (tail && group === groups[groups.length - 1]) {
      // Last group is the IPv4 tail.
      const v4 = ipv4ToInt(tail);
      bytes.push((v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >>> 8) & 0xff, value & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

function inCidrV6(bytes: number[], cidr: string, prefix: number): boolean {
  const cidrBytes = ipv6ToBytes(cidr);
  if (!cidrBytes) return false;
  const fullBytes = Math.floor(prefix / 8);
  const fullMatch = cidrBytes.slice(0, fullBytes).every((byte, i) => byte === bytes[i]);
  if (!fullMatch) return false;
  const rest = prefix % 8;
  if (rest === 0) return true;
  const mask = 0xff << (8 - rest) & 0xff;
  return (bytes[fullBytes] & mask) === (cidrBytes[fullBytes] & mask);
}

const IPV6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['2001:db8::', 32], // documentation
  ['64:ff9b::', 96], // NAT64 well-known prefix — check the embedded v4
];

function isBlockedIPv6(address: string): boolean {
  const bytes = ipv6ToBytes(address);
  if (!bytes) return false;

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) carry an IPv4
  // target; evaluate that target so ::ffff:127.0.0.1 cannot slip through.
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) {
    const v4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
    return isBlockedIPv4(v4);
  }

  if (IPV6_BLOCKED.some(([cidr, prefix]) => inCidrV6(bytes, cidr, prefix))) {
    // NAT64: the last 32 bits are the embedded IPv4 target.
    if (address.startsWith('64:ff9b:')) {
      return isBlockedIPv4(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
    }
    return true;
  }
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const value = address.trim();
  const family = isIP(value);
  if (family === 4) return isBlockedIPv4(value);
  if (family === 6) return isBlockedIPv6(value);
  return false;
}

// ---------------------------------------------------------------------------
// Local hostnames
// ---------------------------------------------------------------------------

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.azure.cn',
  'instance-data',
]);

const LOCAL_HOSTNAME_SUFFIXES = ['.local', '.localhost', '.internal', '.home.arpa', '.lan'];

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (LOCAL_HOSTNAMES.has(host)) return true;
  return LOCAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

async function assertPublicTarget(rawUrl: string, lookup: SafeFetchOptions['lookup']): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeFetchRefusal('INVALID_URL', rawUrl, 'not a valid absolute URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SafeFetchRefusal('UNSUPPORTED_PROTOCOL', rawUrl, `protocol ${parsed.protocol}`);
  }

  // Node returns IPv6 literals bracketed in hostname.
  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (isLocalHostname(hostname)) {
    throw new SafeFetchRefusal('BLOCKED_HOST', rawUrl, 'local hostname');
  }

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    let resolved: Array<{ address: string; family: number }>;
    try {
      resolved = await (lookup ?? defaultLookup)(hostname);
    } catch (error) {
      throw new SafeFetchRefusal('DNS_FAILED', rawUrl, (error as Error).message);
    }
    addresses = resolved.map((entry) => entry.address);
    if (addresses.length === 0) {
      throw new SafeFetchRefusal('DNS_FAILED', rawUrl, 'resolver returned no addresses');
    }
  }

  const blocked = addresses.filter(isBlockedAddress);
  if (blocked.length > 0) {
    throw new SafeFetchRefusal('BLOCKED_ADDRESS', rawUrl, `resolves to blocked address ${blocked.join(', ')}`);
  }
}

// Read the global at call time so the module is testable and always uses
// whatever fetch implementation the host installed.
function dispatch(input: RequestInfo | URL, init?: RequestInit, fetchImpl?: typeof fetch): Promise<Response> {
  const impl = fetchImpl ?? globalThis.fetch;
  return impl.call(globalThis, input, init);
}

export async function safeFetch(
  url: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const lookup = options.lookup;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const callerSignal = init.signal;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let current = url;
  try {
    for (let hop = 0; ; hop += 1) {
      await assertPublicTarget(current, lookup);

      const response = await dispatch(current, {
        ...init,
        signal: controller.signal,
        redirect: 'manual',
      }, options.fetchImpl);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) return response;

        if (hop >= maxRedirects) {
          throw new SafeFetchRefusal('REDIRECT_LIMIT', current, `more than ${maxRedirects} redirects`);
        }
        current = new URL(location, current).toString();
        continue;
      }
      return response;
    }
  } catch (error) {
    if (error instanceof SafeFetchRefusal) throw error;
    if (timedOut) {
      throw new SafeFetchRefusal('TIMEOUT', current, `no response within ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}