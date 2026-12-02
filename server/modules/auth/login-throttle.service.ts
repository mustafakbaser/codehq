import net from 'node:net';

type AddressRecord = { attempts: number; blockedUntil: number; lastAttemptAt: number; hasSignedIn: boolean };

const FREE_ATTEMPTS_PER_ADDRESS = 5;
const MAX_ADDRESS_DELAY_MS = 60_000;
const FREE_ATTEMPTS_OVERALL = 50;
const MAX_OVERALL_DELAY_MS = 5_000;
const FORGET_AFTER_MS = 15 * 60_000;
const MAX_ADDRESSES = 1_000;

function isLoopback(address: string): boolean {
  return address === '::1' || address.startsWith('127.');
}

function normalizeAddress(address: string): string {
  const unmapped = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  if (!net.isIPv6(unmapped) || unmapped === '::1') {
    return unmapped;
  }
  // One IPv6 client usually owns a whole /64 and could take a new address for
  // every attempt.
  const [head, tail] = unmapped.split('::');
  const groups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  while (tail !== undefined && groups.length + tailGroups.length < 8) {
    groups.push('0');
  }
  return `${[...groups, ...tailGroups].slice(0, 4).join(':')}::/64`;
}

/**
 * Used by the Auth routes to tell callers apart. Behind a proxy on this machine
 * every caller has the loopback address, so the last X-Forwarded-For entry, the
 * one that proxy added, is used there. Anyone who can forge it is still held by
 * the overall limit.
 */
export function readLoginAddress(remoteAddress: string | undefined, forwardedFor: string | undefined): string {
  const address = normalizeAddress(remoteAddress ?? '');
  const forwarded = forwardedFor?.split(',').at(-1)?.trim() ?? '';
  return isLoopback(address) && net.isIP(forwarded) !== 0 ? normalizeAddress(forwarded) : address;
}

/**
 * Slows down password guessing. Used by the Auth module with the real clock and
 * by its tests with a fake one.
 *
 * Every wait is short and ends by itself, so nobody can lock the owner out for
 * good: an address waits up to a minute after a run of failures, and a flood
 * from many addresses makes new addresses wait up to five seconds. An address
 * that signed in before is exempt from the second.
 */
export function createLoginThrottle(now: () => number = Date.now) {
  // Ordered by last use: the first entry is the oldest.
  const addresses = new Map<string, AddressRecord>();
  const overall = { attempts: 0, blockedUntil: 0, lastAttemptAt: 0 };

  function readRecord(address: string, time: number): AddressRecord {
    const record = addresses.get(address)
      ?? { attempts: 0, blockedUntil: 0, lastAttemptAt: time, hasSignedIn: false };
    if (time - record.lastAttemptAt > FORGET_AFTER_MS) {
      record.attempts = 0;
    }
    return record;
  }

  function storeRecord(address: string, record: AddressRecord): void {
    addresses.delete(address);
    addresses.set(address, record);
    if (addresses.size > MAX_ADDRESSES) {
      const oldest = addresses.keys().next().value;
      if (oldest !== undefined) {
        addresses.delete(oldest);
      }
    }
  }

  return {
    /**
     * Counts an attempt and returns 0, or returns how long to wait. Attempts
     * count before their password is checked, so that many sent at once are
     * not all checked.
     */
    begin(address: string): number {
      const time = now();
      const record = readRecord(address, time);
      if (time - overall.lastAttemptAt > FORGET_AFTER_MS) {
        overall.attempts = 0;
      }

      const waitMs = Math.max(
        record.blockedUntil - time,
        record.hasSignedIn ? 0 : overall.blockedUntil - time,
      );
      if (waitMs > 0) {
        return waitMs;
      }

      record.attempts += 1;
      record.lastAttemptAt = time;
      const excess = record.attempts - FREE_ATTEMPTS_PER_ADDRESS;
      record.blockedUntil = excess >= 0 ? time + Math.min(MAX_ADDRESS_DELAY_MS, 1_000 * 2 ** excess) : 0;
      storeRecord(address, record);

      overall.attempts += 1;
      overall.lastAttemptAt = time;
      const overallExcess = overall.attempts - FREE_ATTEMPTS_OVERALL;
      if (overallExcess >= 0) {
        overall.blockedUntil = time + Math.min(MAX_OVERALL_DELAY_MS, 250 * 2 ** overallExcess);
      }
      return 0;
    },

    /** Takes the attempt back after a successful sign-in. */
    succeed(address: string): void {
      const time = now();
      storeRecord(address, { attempts: 0, blockedUntil: 0, lastAttemptAt: time, hasSignedIn: true });
      overall.attempts = Math.max(0, overall.attempts - 1);
    },
  };
}
