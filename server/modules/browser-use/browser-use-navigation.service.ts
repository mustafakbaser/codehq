import dns from 'node:dns/promises';
import net from 'node:net';

// Cloud metadata services, and the link-local ranges they and other unauthenticated
// host services live in. Loopback and private networks stay reachable on purpose:
// opening a development server is what the browser is for.
const BLOCKED_IPV4_SUBNETS: Array<[network: string, prefix: number]> = [
  ['169.254.0.0', 16],
  ['100.100.100.200', 32],
];
const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);
// A name that cannot be resolved in time is left to the browser, which may use a proxy.
const LOOKUP_TIMEOUT_MS = 2_000;

const blockedAddresses = new net.BlockList();
for (const [network, prefix] of BLOCKED_IPV4_SUBNETS) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4');
  // The same address through a NAT64 gateway, in the IPv4-compatible form and through a 6to4 relay.
  blockedAddresses.addSubnet(`64:ff9b::${network}`, 96 + prefix, 'ipv6');
  blockedAddresses.addSubnet(`::${network}`, 96 + prefix, 'ipv6');
  const [a, b, c, d] = network.split('.').map(Number);
  blockedAddresses.addSubnet(`2002:${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}::`, 16 + prefix, 'ipv6');
}
blockedAddresses.addSubnet('fe80::', 10, 'ipv6');
blockedAddresses.addAddress('fd00:ec2::254', 'ipv6');
blockedAddresses.addAddress('fd20:ce::254', 'ipv6');

function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  return family !== 0 && blockedAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

async function resolveAddresses(hostname: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string[]>((resolve) => {
    timer = setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS);
  });
  const lookup = dns.lookup(hostname, { all: true }).then(
    (entries) => entries.map((entry) => entry.address),
    () => [],
  );
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Throws when a URL leads to a link-local or cloud metadata address, directly or
 * through DNS. Used by the Browser service before a navigation and for the page and
 * frame URLs a redirect, a link or a script ended up on.
 */
export async function assertBrowserDestinationAllowed(rawUrl: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return;
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const blocked = BLOCKED_HOSTNAMES.has(hostname)
    || (net.isIP(hostname) ? isBlockedAddress(hostname) : (await resolveAddresses(hostname)).some(isBlockedAddress));
  if (blocked) {
    throw new Error(`Browser does not open link-local or cloud metadata addresses: ${hostname}`);
  }
}
