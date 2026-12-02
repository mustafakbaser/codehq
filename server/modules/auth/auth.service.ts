import { AppError } from '@/shared/utils.js';

type AuthUser = {
  id: number | bigint;
  username: string;
};

type AuthLoginUser = AuthUser & { password_hash: string };

type AuthDependencies = {
  users: {
    hasUsers(): boolean;
    createUser(username: string, passwordHash: string): AuthUser;
    getUserByUsername(username: string): AuthLoginUser | undefined;
    updateLastLogin(userId: number): void;
  };
  /** Runs the callback in one database transaction, rolled back when it throws. */
  runInTransaction<T>(operation: () => T): T;
  hashPassword(password: string): Promise<string>;
  comparePassword(password: string, passwordHash: string): Promise<boolean>;
  generateToken(user: AuthUser): string;
  revokeToken(token: string): void;
  loginThrottle: {
    begin(address: string): number;
    succeed(address: string): void;
  };
};

const MIN_USERNAME_LENGTH = 3;
// Applies to new accounts only; an existing shorter password keeps working.
const MIN_PASSWORD_LENGTH = 12;

// A hash of a random password nobody knows, with the cost real ones are stored
// with: an unknown username then takes as long to refuse as a wrong password.
const UNKNOWN_USER_PASSWORD_HASH = '$2b$12$aRi4CdDOJVcF5EkirXoDYOpoxBGjCIue0hd/n19r1nnsqiwMkFb.m';

function numericUserId(userId: number | bigint): number {
  return Number(userId);
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/**
 * Creates the Auth application service around explicit persistence, crypto,
 * transaction, and token dependencies.
 */
export function createAuthService(dependencies: AuthDependencies) {
  return {
    getStatus() {
      return {
        needsSetup: !dependencies.users.hasUsers(),
        isAuthenticated: false,
      };
    },

    /**
     * Creates the owner account. Anyone who reaches the server may do that until
     * it exists, so `setupAllowed` has to say that the address the request was
     * made to is this server's own and not a name another site points at it.
     */
    async register(
      usernameInput: unknown,
      passwordInput: unknown,
      request: { setupAllowed: boolean; host: string | undefined },
    ) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';

      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }
      if (username.length < MIN_USERNAME_LENGTH || password.length < MIN_PASSWORD_LENGTH) {
        throw new AppError(
          `Username must be at least ${MIN_USERNAME_LENGTH} characters, password at least ${MIN_PASSWORD_LENGTH} characters`,
          { code: 'AUTH_CREDENTIALS_TOO_SHORT', statusCode: 400 },
        );
      }

      const assertNoUsers = () => {
        if (dependencies.users.hasUsers()) {
          throw new AppError('User already exists. This is a single-user system.', {
            code: 'AUTH_USER_ALREADY_CONFIGURED',
            statusCode: 403,
          });
        }
      };
      assertNoUsers();
      if (!request.setupAllowed) {
        const host = (request.host ?? '').slice(0, 100);
        throw new AppError(
          `The first account cannot be created at "${host}". Create it at http://localhost:<port> or by IP address, `
            + 'or add the host name to CLOUDCLI_ALLOWED_HOSTS and restart the server.',
          { code: 'AUTH_SETUP_HOST_NOT_ALLOWED', statusCode: 403 },
        );
      }

      // Hashed before the transaction: a transaction held across an await would
      // take in the statements of every other request on the connection.
      const passwordHash = await dependencies.hashPassword(password);
      try {
        const { user, token } = dependencies.runInTransaction(() => {
          // Another registration may have finished while this one was hashing.
          assertNoUsers();
          const created = dependencies.users.createUser(username, passwordHash);
          return { user: created, token: dependencies.generateToken(created) };
        });
        dependencies.users.updateLastLogin(numericUserId(user.id));

        return {
          success: true,
          user: { id: user.id, username: user.username },
          token,
        };
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new AppError('Username already exists', {
            code: 'AUTH_USERNAME_CONFLICT',
            statusCode: 409,
          });
        }
        throw error;
      }
    },

    async login(usernameInput: unknown, passwordInput: unknown, address: string) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';
      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }

      const waitMs = dependencies.loginThrottle.begin(address);
      if (waitMs > 0) {
        const retryAfterSeconds = Math.ceil(waitMs / 1000);
        throw new AppError(`Too many sign-in attempts. Try again in ${retryAfterSeconds} s.`, {
          code: 'AUTH_TOO_MANY_ATTEMPTS',
          statusCode: 429,
          details: { retryAfterSeconds },
        });
      }

      const user = dependencies.users.getUserByUsername(username);
      const validPassword = await dependencies.comparePassword(
        password,
        user?.password_hash ?? UNKNOWN_USER_PASSWORD_HASH,
      );
      if (!user || !validPassword) {
        throw new AppError('Invalid username or password', {
          code: 'AUTH_INVALID_CREDENTIALS',
          statusCode: 401,
        });
      }

      dependencies.loginThrottle.succeed(address);
      dependencies.users.updateLastLogin(numericUserId(user.id));
      return {
        success: true,
        user: { id: user.id, username: user.username },
        token: dependencies.generateToken(user),
      };
    },

    getCurrentUser(user: unknown) {
      return { user };
    },

    refreshSession(user: unknown) {
      if (
        typeof user !== 'object'
        || user === null
        || !('id' in user)
        || !('username' in user)
        || (typeof user.id !== 'number' && typeof user.id !== 'bigint')
        || typeof user.username !== 'string'
      ) {
        throw new AppError('Authenticated user is required', {
          code: 'AUTH_USER_REQUIRED',
          statusCode: 401,
        });
      }

      return { token: dependencies.generateToken(user as AuthUser) };
    },

    /** Ends the token the request was made with; platform requests carry none. */
    logout(token: string | null) {
      if (token) {
        dependencies.revokeToken(token);
      }
      return { success: true, message: 'Logged out successfully' };
    },
  };
}
