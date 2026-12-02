import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/shared/utils.js';

import { createAuthService } from '../auth.service.js';

type AuthDependencies = Parameters<typeof createAuthService>[0];

function createDependencies(overrides: Partial<AuthDependencies> = {}): AuthDependencies {
  return {
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => ({ id: 1, username, password_hash: passwordHash }),
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
    },
    runInTransaction: (operation) => operation(),
    hashPassword: async () => 'hashed-password',
    comparePassword: async () => false,
    generateToken: () => 'signed-token',
    revokeToken: () => undefined,
    loginThrottle: { begin: () => 0, succeed: () => undefined },
    ...overrides,
  };
}

const LOCAL_SETUP = { setupAllowed: true, host: 'localhost:3001' };

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof AppError && error.code === code;
}

test('register hashes credentials before its transaction and commits through injected dependencies', async () => {
  const operations: string[] = [];
  const service = createAuthService(createDependencies({
    runInTransaction: (operation) => {
      operations.push('begin');
      const result = operation();
      operations.push('commit');
      return result;
    },
    hashPassword: async (password) => {
      operations.push(`hash:${password}`);
      return 'hash';
    },
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => {
        operations.push(`create:${username}:${passwordHash}`);
        return { id: 1, username, password_hash: passwordHash };
      },
      getUserByUsername: () => undefined,
      updateLastLogin: (userId) => operations.push(`login:${userId}`),
    },
  }));

  const result = await service.register('alice', 'secret-phrase', LOCAL_SETUP);

  assert.equal(result.token, 'signed-token');
  assert.deepEqual(operations, ['hash:secret-phrase', 'begin', 'create:alice:hash', 'commit', 'login:1']);
});

test('login rejects an invalid password without issuing a token', async () => {
  let tokenIssued = false;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
    },
    comparePassword: async () => false,
    generateToken: () => {
      tokenIssued = true;
      return 'token';
    },
  }));

  await assert.rejects(
    service.login('alice', 'wrong-password', '192.0.2.1'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS',
  );
  assert.equal(tokenIssued, false);
});

test('refreshSession issues a replacement token for the authenticated user', () => {
  let tokenUser: { id: number | bigint; username: string } | undefined;
  const service = createAuthService(createDependencies({
    generateToken: (user) => {
      tokenUser = user;
      return 'replacement-token';
    },
  }));

  const result = service.refreshSession({ id: 7, username: 'alice' });

  assert.deepEqual(result, { token: 'replacement-token' });
  assert.deepEqual(tokenUser, { id: 7, username: 'alice' });
});

test('two registrations at once create one account and refuse the other clearly', async () => {
  const usernames: string[] = [];
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => usernames.length > 0,
      createUser: (username) => ({ id: usernames.push(username), username }),
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
    },
  }));

  const results = await Promise.allSettled([
    service.register('alice', 'secret-phrase', LOCAL_SETUP),
    service.register('mallory', 'secret-phrase', LOCAL_SETUP),
  ]);

  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.ok(rejectsWith('AUTH_USER_ALREADY_CONFIGURED')((results[1] as PromiseRejectedResult).reason));
  assert.deepEqual(usernames, ['alice']);
});

test('the first account needs a trusted address and a 12-character password', async () => {
  let hashed = 0;
  const service = createAuthService(createDependencies({
    hashPassword: async () => {
      hashed += 1;
      return 'hash';
    },
  }));

  await assert.rejects(
    service.register('alice', 'secret-phrase', { setupAllowed: false, host: 'rebound.example:3001' }),
    (error: unknown) => rejectsWith('AUTH_SETUP_HOST_NOT_ALLOWED')(error)
      && /rebound\.example:3001.*CLOUDCLI_ALLOWED_HOSTS/s.test((error as AppError).message),
  );
  await assert.rejects(
    service.register('alice', 'elevenchars', LOCAL_SETUP),
    rejectsWith('AUTH_CREDENTIALS_TOO_SHORT'),
  );
  assert.equal(hashed, 0);
});

test('an existing short password still signs in', async () => {
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
    },
    comparePassword: async (password) => password === 'six666',
  }));

  assert.equal((await service.login('alice', 'six666', '192.0.2.1')).token, 'signed-token');
});

test('an unknown username is compared against a hash of the same cost', async () => {
  const comparedHashes: string[] = [];
  const service = createAuthService(createDependencies({
    comparePassword: async (_password, passwordHash) => {
      comparedHashes.push(passwordHash);
      return true;
    },
  }));

  // Even a match must not sign anyone in.
  await assert.rejects(service.login('nobody', 'secret-phrase', '192.0.2.1'), rejectsWith('AUTH_INVALID_CREDENTIALS'));
  assert.equal(comparedHashes.length, 1);
  assert.match(comparedHashes[0], /^\$2b\$12\$/);
});

test('a throttled login is refused before the password is looked at', async () => {
  let compared = 0;
  const succeeded: string[] = [];
  let waitMs = 0;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
    },
    comparePassword: async () => {
      compared += 1;
      return true;
    },
    loginThrottle: { begin: () => waitMs, succeed: (address) => succeeded.push(address) },
  }));

  await service.login('alice', 'secret-phrase', '192.0.2.1');
  assert.deepEqual(succeeded, ['192.0.2.1']);

  waitMs = 1_200;
  await assert.rejects(
    service.login('alice', 'secret-phrase', '192.0.2.1'),
    (error: unknown) => rejectsWith('AUTH_TOO_MANY_ATTEMPTS')(error)
      && (error as AppError).statusCode === 429
      && (error as AppError).message.includes('2 s'),
  );
  assert.equal(compared, 1);
});

test('logout revokes the token of the request', () => {
  const revoked: string[] = [];
  const service = createAuthService(createDependencies({ revokeToken: (token) => revoked.push(token) }));

  assert.equal(service.logout('bearer-token').success, true);
  assert.equal(service.logout(null).success, true);
  assert.deepEqual(revoked, ['bearer-token']);
});
