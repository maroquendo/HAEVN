import { createCipheriv, createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Pool } from 'pg';
import type { DecodedIdToken, UserRecord } from 'firebase-admin/auth';
import { config } from './config';

// Node 22.12+ loads synchronous ESM packages through its native module loader.
// This also avoids running Better Auth inside a test runner's VM module graph.
const nativeRequire = createRequire(__filename);
const importEsm = async (specifier: string): Promise<any> => nativeRequire(specifier);
let instance: Promise<any> | undefined;
let pool: Pool | undefined;
let initialized: Promise<void> | undefined;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const legacyPrefix = 'firebase-scrypt:';

export interface LegacyHashConfig {
  signerKey: string;
  saltSeparator: string;
  rounds: number;
  memCost: number;
}

/** Firebase's published scrypt test vector covers this migration-only verifier. */
export const verifyLegacyPassword = async (
  password: string, salt: string, hash: string, parameters: LegacyHashConfig,
): Promise<boolean> => {
  if (!Number.isInteger(parameters.memCost) || parameters.memCost < 1 || parameters.memCost > 20
    || !Number.isInteger(parameters.rounds) || parameters.rounds < 1 || parameters.rounds > 32) {
    throw new Error('Invalid imported password hashing parameters.');
  }
  const N = 2 ** parameters.memCost;
  const key = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, Buffer.concat([Buffer.from(salt, 'base64'), Buffer.from(parameters.saltSeparator, 'base64')]), 32,
      { N, r: parameters.rounds, p: 1, maxmem: Math.max(64 * 1024 * 1024, 256 * N * parameters.rounds) },
      (error, result) => error ? reject(error) : resolve(result));
  });
  const cipher = createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
  const actual = Buffer.concat([cipher.update(Buffer.from(parameters.signerKey, 'base64')), cipher.final()]);
  const expected = Buffer.from(hash, 'base64');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

export const authPool = (): Pool => {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for local authentication.');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
    pool.on('error', () => console.error('Authentication database connection failed.'));
  }
  return pool;
};

export const authBaseUrl = (): string => (process.env.AUTH_BASE_URL || config.appBaseUrl).replace(/\/$/, '');
export const authAvailability = () => ({
  google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  passwordReset: Boolean(config.resendApiKey()),
  emailVerification: Boolean(config.resendApiKey()),
});

const sendAuthEmail = async (to: string, url: string, kind: 'reset' | 'verify'): Promise<void> => {
  const key = config.resendApiKey();
  if (!key) throw new Error('Account emails are not configured. Contact the family owner for help.');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: config.emailFrom, to: [to],
      subject: kind === 'reset' ? 'Reset your HAEVN password' : 'Verify your HAEVN email',
      text: `${kind === 'reset' ? 'Reset your password' : 'Verify your email address'} using this link:\n\n${url}\n\nIf you did not request this, you can ignore this email.`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('The account email could not be sent. Please try again later.');
};

const getLegacyHashConfig = async (): Promise<LegacyHashConfig> => {
  const path = process.env.LEGACY_AUTH_HASH_CONFIG_FILE;
  if (!path) throw new Error('The imported password verifier is not configured.');
  const source = JSON.parse(await readFile(path, 'utf8'));
  const value = source.hashConfig || source;
  const parameters = {
    signerKey: value.signerKey || value.signerKeyBase64 || value.base64_signer_key,
    saltSeparator: value.saltSeparator || value.saltSeparatorBase64 || value.base64_salt_separator || '',
    rounds: Number(value.rounds), memCost: Number(value.memCost ?? value.memoryCost ?? value.mem_cost),
  };
  if (typeof parameters.signerKey !== 'string' || !parameters.signerKey || !Number.isInteger(parameters.rounds)
    || parameters.rounds < 1 || parameters.rounds > 32 || !Number.isInteger(parameters.memCost)
    || parameters.memCost < 1 || parameters.memCost > 20) throw new Error('The imported password hashing configuration is invalid.');
  return parameters;
};

export const getLocalAuth = (): Promise<any> => {
  if (!instance) instance = (async () => {
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret || secret.length < 32) throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters.');
    const [{ betterAuth }, { bearer }, crypto] = await Promise.all([
      importEsm('better-auth'), importEsm('better-auth/plugins'), importEsm('better-auth/crypto'),
    ]);
    return betterAuth({
      appName: 'HAEVN', baseURL: authBaseUrl(), basePath: '/api/auth', secret,
      database: authPool(),
      trustedOrigins: [...new Set([...config.corsOrigins, config.appBaseUrl, authBaseUrl()])],
      user: { modelName: 'haevn_auth_user' },
      account: { modelName: 'haevn_auth_account', accountLinking: { enabled: true, trustedProviders: ['google'] } },
      session: { modelName: 'haevn_auth_session', expiresIn: 30 * 86400, updateAge: 86400, cookieCache: { enabled: false } },
      verification: { modelName: 'haevn_auth_verification' },
      rateLimit: { enabled: true, storage: 'database', modelName: 'haevn_auth_rate_limit', window: 60, max: 60,
        customRules: { '/sign-in/email': { window: 60, max: 5 }, '/sign-up/email': { window: 60, max: 3 }, '/request-password-reset': { window: 60, max: 3 } } },
      // Startup runs Better Auth's migrations before accepting requests. Its
      // eager production assertion otherwise races a brand-new database.
      advanced: { database: { generateId: () => randomUUID(), validateSchema: false }, ipAddress: { ipAddressHeaders: ['x-haevn-client-ip'] } },
      plugins: [bearer()],
      emailAndPassword: {
        enabled: true, minPasswordLength: 8, maxPasswordLength: 128, requireEmailVerification: false,
        revokeSessionsOnPasswordReset: true,
        password: {
          hash: crypto.hashPassword,
          verify: async ({ hash, password }: { hash: string; password: string }) => {
            if (!hash.startsWith(legacyPrefix)) return crypto.verifyPassword({ hash, password });
            const legacy = JSON.parse(Buffer.from(hash.slice(legacyPrefix.length), 'base64url').toString('utf8'));
            if (!await verifyLegacyPassword(password, legacy.salt, legacy.hash, await getLegacyHashConfig())) return false;
            // The old hash stops being needed after the first successful sign-in.
            const upgraded = await crypto.hashPassword(password);
            await authPool().query('UPDATE haevn_auth_account SET password=$1, "updatedAt"=NOW() WHERE password=$2 AND "providerId"=\'credential\'', [upgraded, hash]);
            return true;
          },
        },
        sendResetPassword: async ({ user, url }: any) => sendAuthEmail(user.email, url, 'reset'),
      },
      emailVerification: {
        sendOnSignUp: false, sendOnSignIn: false, autoSignInAfterVerification: false,
        sendVerificationEmail: async ({ user, url }: any) => sendAuthEmail(user.email, url, 'verify'),
      },
      socialProviders: authAvailability().google ? {
        google: { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET },
      } : {},
      databaseHooks: {
        session: { create: { before: async (session: any) => {
          const result = await authPool().query('SELECT disabled FROM haevn_auth_metadata WHERE uid=$1', [session.userId]);
          if (result.rows[0]?.disabled === true) return false;
          return { data: session };
        } } },
      },
    });
  })();
  return instance;
};

export const initializeLocalAuth = (): Promise<void> => {
  if (!initialized) initialized = (async () => {
    const auth = await getLocalAuth();
    const { getMigrations } = await importEsm('better-auth/db/migration');
    const migration = await getMigrations(auth.options);
    await migration.runMigrations();
    await authPool().query(`
      CREATE TABLE IF NOT EXISTS haevn_auth_metadata (
        uid TEXT PRIMARY KEY REFERENCES haevn_auth_user(id) ON DELETE CASCADE,
        disabled BOOLEAN NOT NULL DEFAULT FALSE,
        claims JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE TABLE IF NOT EXISTS haevn_auth_exchange (
        digest TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES haevn_auth_user(id) ON DELETE CASCADE,
        claims JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS haevn_auth_session_claims (
        session_id TEXT PRIMARY KEY REFERENCES haevn_auth_session(id) ON DELETE CASCADE,
        claims JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS haevn_auth_exchange_expiry ON haevn_auth_exchange(expires_at);
    `);
    const legacy = await authPool().query('SELECT 1 FROM haevn_auth_account WHERE password LIKE \'firebase-scrypt:%\' LIMIT 1');
    if (legacy.rowCount) await getLegacyHashConfig();
    await cleanupAuthRows();
  })();
  return initialized;
};

const cleanupAuthRows = async (): Promise<void> => {
  await authPool().query(`
    DELETE FROM haevn_auth_session WHERE "expiresAt" < NOW();
    DELETE FROM haevn_auth_verification WHERE "expiresAt" < NOW();
    DELETE FROM haevn_auth_exchange WHERE expires_at < NOW();
    DELETE FROM haevn_auth_rate_limit WHERE "lastRequest" < (EXTRACT(EPOCH FROM NOW()) * 1000 - 172800000);
  `);
};

export const cleanupLocalAuth = async (): Promise<void> => {
  await initializeLocalAuth();
  await cleanupAuthRows();
};

const userMissing = () => Object.assign(new Error('Account not found.'), { code: 'auth/user-not-found' });
const invalidSession = () => Object.assign(new Error('Invalid session.'), { code: 'auth/invalid-id-token' });
const authUser = (row: any): UserRecord => ({
  uid: row.id, email: row.email.endsWith('@children.haevn.invalid') ? undefined : row.email,
  emailVerified: row.emailVerified, displayName: row.name, photoURL: row.image || undefined,
  disabled: row.disabled === true, customClaims: row.claims || {},
} as UserRecord);

export const publicAuthUser = (user: UserRecord) => ({
  uid: user.uid, email: user.email || null, emailVerified: user.emailVerified,
  displayName: user.displayName || null, photoURL: user.photoURL || null,
});

export const localAdminAuth = {
  async getUser(uid: string): Promise<UserRecord> {
    await initializeLocalAuth();
    const result = await authPool().query('SELECT u.*, m.disabled, m.claims FROM haevn_auth_user u LEFT JOIN haevn_auth_metadata m ON m.uid=u.id WHERE u.id=$1', [uid]);
    if (!result.rows[0]) throw userMissing();
    return authUser(result.rows[0]);
  },
  async getUserByEmail(email: string): Promise<UserRecord> {
    await initializeLocalAuth();
    const result = await authPool().query('SELECT u.*, m.disabled, m.claims FROM haevn_auth_user u LEFT JOIN haevn_auth_metadata m ON m.uid=u.id WHERE lower(u.email)=$1', [email.trim().toLowerCase()]);
    if (!result.rows[0]) throw userMissing();
    return authUser(result.rows[0]);
  },
  async createUser(input: { uid?: string; email?: string; password?: string; displayName?: string; photoURL?: string; emailVerified?: boolean; disabled?: boolean }): Promise<UserRecord> {
    await initializeLocalAuth();
    const uid = input.uid || randomUUID();
    const connection = await authPool().connect();
    try {
      await connection.query('BEGIN');
      await connection.query('INSERT INTO haevn_auth_user (id,name,email,"emailVerified",image,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW(),NOW())',
        [uid, input.displayName || 'HAEVN member', input.email?.trim().toLowerCase() || `${hashToken(uid)}@children.haevn.invalid`, input.emailVerified || false, input.photoURL || null]);
      await connection.query('INSERT INTO haevn_auth_metadata (uid,disabled) VALUES ($1,$2)', [uid, input.disabled || false]);
      if (input.password) {
        const { hashPassword } = await importEsm('better-auth/crypto');
        await connection.query('INSERT INTO haevn_auth_account (id,"userId","accountId","providerId",password,"createdAt","updatedAt") VALUES ($1,$2,$2,\'credential\',$3,NOW(),NOW())', [randomUUID(), uid, await hashPassword(input.password)]);
      }
      await connection.query('COMMIT');
    } catch (error) { await connection.query('ROLLBACK'); throw error; } finally { connection.release(); }
    return localAdminAuth.getUser(uid);
  },
  async updateUser(uid: string, changes: { displayName?: string; photoURL?: string; email?: string; emailVerified?: boolean; disabled?: boolean; password?: string }): Promise<UserRecord> {
    await localAdminAuth.getUser(uid);
    const mapping: Record<string, string> = { displayName: 'name', photoURL: 'image', email: 'email', emailVerified: 'emailVerified' };
    for (const [key, column] of Object.entries(mapping)) {
      if (changes[key as keyof typeof changes] !== undefined) {
        await authPool().query(`UPDATE haevn_auth_user SET "${column}"=$1,"updatedAt"=NOW() WHERE id=$2`, [changes[key as keyof typeof changes], uid]);
      }
    }
    if (changes.disabled !== undefined) {
      await authPool().query('INSERT INTO haevn_auth_metadata (uid,disabled) VALUES ($1,$2) ON CONFLICT(uid) DO UPDATE SET disabled=EXCLUDED.disabled', [uid, changes.disabled]);
      if (changes.disabled) await localAdminAuth.revokeRefreshTokens(uid);
    }
    if (changes.password) {
      const { hashPassword } = await importEsm('better-auth/crypto');
      const password = await hashPassword(changes.password);
      const result = await authPool().query('UPDATE haevn_auth_account SET password=$1,"updatedAt"=NOW() WHERE "userId"=$2 AND "providerId"=\'credential\'', [password, uid]);
      if (!result.rowCount) await authPool().query('INSERT INTO haevn_auth_account (id,"userId","accountId","providerId",password,"createdAt","updatedAt") VALUES ($1,$2,$2,\'credential\',$3,NOW(),NOW())', [randomUUID(), uid, password]);
      await localAdminAuth.revokeRefreshTokens(uid);
    }
    return localAdminAuth.getUser(uid);
  },
  async deleteUser(uid: string): Promise<void> {
    await localAdminAuth.getUser(uid);
    const auth = await getLocalAuth();
    await (await auth.$context).internalAdapter.deleteUser(uid);
  },
  async setCustomUserClaims(uid: string, claims: Record<string, unknown> | null): Promise<void> {
    await localAdminAuth.getUser(uid);
    await authPool().query('INSERT INTO haevn_auth_metadata (uid,claims) VALUES ($1,$2) ON CONFLICT(uid) DO UPDATE SET claims=EXCLUDED.claims', [uid, JSON.stringify(claims || {})]);
  },
  async revokeRefreshTokens(uid: string): Promise<void> {
    await initializeLocalAuth();
    await authPool().query('DELETE FROM haevn_auth_session WHERE "userId"=$1', [uid]);
    await authPool().query('DELETE FROM haevn_auth_exchange WHERE uid=$1', [uid]);
  },
  async verifyIdToken(token: string, _checkRevoked = true): Promise<DecodedIdToken> {
    await initializeLocalAuth();
    if (!token || token.length > 512) throw invalidSession();
    const auth = await getLocalAuth();
    const result = await auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${token}` }), query: { disableCookieCache: true } });
    if (!result) throw invalidSession();
    const user = await localAdminAuth.getUser(result.user.id);
    if (user.disabled) throw Object.assign(new Error('Account disabled.'), { code: 'auth/user-disabled' });
    const bound = await authPool().query('SELECT claims FROM haevn_auth_session_claims WHERE session_id=$1', [result.session.id]);
    const claims = bound.rows[0]?.claims || user.customClaims || {};
    if (user.customClaims?.role === 'child' && claims.role !== 'child') throw invalidSession();
    return {
      ...claims, uid: user.uid, sub: user.uid, email: user.email, email_verified: user.emailVerified,
      name: user.displayName, picture: user.photoURL, aud: 'haevn', iss: authBaseUrl(),
      iat: Math.floor(new Date(result.session.createdAt).getTime() / 1000),
      auth_time: Math.floor(new Date(result.session.createdAt).getTime() / 1000),
      exp: Math.floor(new Date(result.session.expiresAt).getTime() / 1000),
      firebase: { identities: {}, sign_in_provider: claims.role === 'child' ? 'custom' : 'local' },
    } as DecodedIdToken;
  },
  async createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string> {
    if (claims?.role !== 'child' || typeof claims.familyId !== 'string' || typeof claims.childId !== 'string'
      || !Number.isSafeInteger(claims.credentialVersion) || Number(claims.credentialVersion) < 1) {
      throw new Error('A child identity is required.');
    }
    try { await localAdminAuth.getUser(uid); } catch (error: any) {
      if (error.code !== 'auth/user-not-found') throw error;
      await localAdminAuth.createUser({ uid, displayName: 'Child' });
    }
    await localAdminAuth.setCustomUserClaims(uid, { role: 'child' });
    const token = randomBytes(32).toString('base64url');
    await authPool().query('DELETE FROM haevn_auth_exchange WHERE expires_at < NOW()');
    await authPool().query('INSERT INTO haevn_auth_exchange (digest,uid,claims,expires_at) VALUES ($1,$2,$3,NOW()+INTERVAL \'2 minutes\')', [hashToken(token), uid, JSON.stringify(claims)]);
    return token;
  },
};

export const exchangeChildToken = async (token: string, validate: (claims: DecodedIdToken) => Promise<void>) => {
  await initializeLocalAuth();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid child sign-in token.');
  // A single DELETE...RETURNING makes replay impossible across API processes.
  const consumed = await authPool().query('DELETE FROM haevn_auth_exchange WHERE digest=$1 AND expires_at>NOW() RETURNING uid,claims', [hashToken(token)]);
  if (!consumed.rows[0]) throw new Error('This child sign-in token has expired or was already used.');
  const { uid, claims } = consumed.rows[0];
  await validate({ ...claims, uid, sub: uid } as DecodedIdToken);
  const auth = await getLocalAuth();
  const session = await (await auth.$context).internalAdapter.createSession(uid);
  if (!session) throw new Error('This child account is not available.');
  try {
    await authPool().query('INSERT INTO haevn_auth_session_claims (session_id,claims) VALUES ($1,$2)', [session.id, JSON.stringify(claims)]);
    await validate({ ...claims, uid, sub: uid } as DecodedIdToken);
  } catch (error) { await authPool().query('DELETE FROM haevn_auth_session WHERE id=$1', [session.id]); throw error; }
  return { token: session.token, user: publicAuthUser(await localAdminAuth.getUser(uid)), claims: await localAdminAuth.verifyIdToken(session.token) };
};

/** Import only into an empty auth store; never overwrite live accounts or hashes. */
export const importFirebaseUsers = async (users: Array<Record<string, any>>): Promise<{ imported: number }> => {
  await initializeLocalAuth();
  if (users.some(user => Boolean(user.passwordHash))) await getLegacyHashConfig();
  const client = await authPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE haevn_auth_user IN ACCESS EXCLUSIVE MODE');
    if (Number((await client.query('SELECT COUNT(*) AS count FROM haevn_auth_user')).rows[0].count)) throw new Error('Authentication import requires an empty destination.');
    for (const user of users) {
      const uid = user.uid || user.localId;
      if (!uid || !user.email) throw new Error('An imported parent is missing a UID or email.');
      await client.query('INSERT INTO haevn_auth_user (id,name,email,"emailVerified",image,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW(),NOW())',
        [uid, user.displayName || 'Parent', user.email.toLowerCase(), Boolean(user.emailVerified), user.photoURL || user.photoUrl || null]);
      let claims = user.customClaims || user.customAttributes || {};
      if (typeof claims === 'string') claims = JSON.parse(claims);
      await client.query('INSERT INTO haevn_auth_metadata (uid,disabled,claims) VALUES ($1,$2,$3)', [uid, Boolean(user.disabled), JSON.stringify(claims)]);
      const hash = user.passwordHash;
      const salt = user.passwordSalt || user.salt;
      const providers = user.providerData || user.providerUserInfo || [];
      if (hash && salt) {
        const password = legacyPrefix + Buffer.from(JSON.stringify({ hash, salt })).toString('base64url');
        await client.query('INSERT INTO haevn_auth_account (id,"userId","accountId","providerId",password,"createdAt","updatedAt") VALUES ($1,$2,$2,\'credential\',$3,NOW(),NOW())', [randomUUID(), uid, password]);
      } else if (providers.some((provider: any) => provider.providerId === 'password')) {
        throw new Error('A password account is missing its exported hash or salt.');
      }
      for (const provider of providers) {
        if (provider.providerId !== 'google.com') continue;
        const accountId = provider.uid || provider.rawId || provider.federatedId;
        if (!accountId) throw new Error('An imported Google account is missing its provider ID.');
        await client.query('INSERT INTO haevn_auth_account (id,"userId","accountId","providerId","createdAt","updatedAt") VALUES ($1,$2,$3,\'google\',NOW(),NOW())', [randomUUID(), uid, accountId]);
      }
    }
    await client.query('COMMIT');
    return { imported: users.length };
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
};

export const closeLocalAuth = async (): Promise<void> => {
  await pool?.end(); pool = undefined; instance = undefined; initialized = undefined;
};
