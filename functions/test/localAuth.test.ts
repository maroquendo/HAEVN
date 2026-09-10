import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authPool, closeLocalAuth, exchangeChildToken, getLocalAuth, importFirebaseUsers, initializeLocalAuth, localAdminAuth, verifyLegacyPassword } from '../src/localAuth';

// Public Firebase reference vector, never real account data:
// https://github.com/firebase/scrypt/blob/master/README.md
const legacy = {
  signerKey: 'jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==',
  saltSeparator: 'Bw==', rounds: 8, memCost: 14,
};
const passwordHash = 'lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==';
const passwordSalt = '42xEC+ixf3L2lw==';

describe('imported Firebase password verification', () => {
  it('matches the published Firebase vector and rejects a wrong password', async () => {
    expect(await verifyLegacyPassword('user1password', passwordSalt, passwordHash, legacy)).toBe(true);
    expect(await verifyLegacyPassword('wrongpassword', passwordSalt, passwordHash, legacy)).toBe(false);
  });
  it('bounds work before accepting imported hash parameters', async () => {
    await expect(verifyLegacyPassword('password', passwordSalt, passwordHash, { ...legacy, memCost: 31 })).rejects.toThrow('parameters');
  });
});

const databaseUrl = process.env.HAEVN_AUTH_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('PostgreSQL authentication integration', { timeout: 30000 }, () => {
  const prefix = `auth_test_${randomUUID()}`;
  const importedUid = `${prefix}_imported`;
  const googleUid = `${prefix}_google`;
  const tracked = new Set<string>();
  let folder = '';
  let previous: Record<string, string | undefined>;
  const call = async (path: string, body?: Record<string, unknown>, token?: string) => {
    const headers = new Headers({ Origin: 'http://localhost:3101', 'x-haevn-client-ip': `203.0.${randomInt(256)}.${randomInt(1, 255)}` });
    if (body) headers.set('Content-Type', 'application/json');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return (await getLocalAuth()).handler(new Request(`http://localhost:3101/api/auth${path}`, {
      method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
  };
  beforeAll(async () => {
    if (!new URL(databaseUrl!).pathname.includes('auth_test')) throw new Error('Use an isolated auth_test database.');
    previous = Object.fromEntries(['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AUTH_BASE_URL', 'LEGACY_AUTH_HASH_CONFIG_FILE'].map(key => [key, process.env[key]]));
    process.env.DATABASE_URL = databaseUrl;
    process.env.BETTER_AUTH_SECRET = randomUUID() + randomUUID();
    process.env.AUTH_BASE_URL = 'http://localhost:3101';
    folder = await mkdtemp(join(tmpdir(), 'haevn-auth-test-'));
    const path = join(folder, 'public-fixture-hash-config.json');
    await writeFile(path, JSON.stringify(legacy));
    process.env.LEGACY_AUTH_HASH_CONFIG_FILE = path;
    await initializeLocalAuth();
  }, 30000);

  afterAll(async () => {
    for (const uid of tracked) await localAdminAuth.deleteUser(uid).catch(() => undefined);
    await closeLocalAuth();
    if (folder) await rm(folder, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous || {})) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it('imports stable parent IDs and provider IDs, verifies old passwords, then upgrades the hash', async () => {
    await importFirebaseUsers([
      { uid: importedUid, email: `${prefix}-imported@example.test`, emailVerified: true, passwordHash, passwordSalt, providerData: [{ providerId: 'password' }] },
      { uid: googleUid, email: `${prefix}-google@example.test`, emailVerified: true, providerData: [{ providerId: 'google.com', uid: 'public-test-google-sub' }] },
    ]);
    tracked.add(importedUid); tracked.add(googleUid);
    const response = await call('/sign-in/email', { email: `${prefix}-imported@example.test`, password: 'user1password' });
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.user.id).toBe(importedUid);
    expect((await localAdminAuth.verifyIdToken(payload.token)).email_verified).toBe(true);
    const row = (await authPool().query('SELECT password FROM haevn_auth_account WHERE "userId"=$1', [importedUid])).rows[0];
    expect(row.password).not.toMatch(/^firebase-scrypt:/);
    expect((await authPool().query('SELECT "accountId" FROM haevn_auth_account WHERE "userId"=$1', [googleUid])).rows[0].accountId).toBe('public-test-google-sub');
    await expect(importFirebaseUsers([])).rejects.toThrow('empty destination');
  });

  it('registers, signs in, rejects bad passwords, and revokes persisted sessions', async () => {
    const email = `${prefix}-new@example.test`;
    const response = await call('/sign-up/email', { email, password: 'correct-password-123', name: 'Test Parent' });
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    tracked.add(payload.user.id);
    expect((await localAdminAuth.verifyIdToken(payload.token)).uid).toBe(payload.user.id);
    expect((await call('/sign-in/email', { email, password: 'incorrect-password' })).status).toBe(401);
    const login = await call('/sign-in/email', { email, password: 'correct-password-123' });
    expect(login.status).toBe(200);
    const second = await login.json() as any;
    await localAdminAuth.revokeRefreshTokens(payload.user.id);
    await expect(localAdminAuth.verifyIdToken(payload.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
    await expect(localAdminAuth.verifyIdToken(second.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
  });

  it('keeps child claims bound to each session and consumes each exchange only once', async () => {
    const uid = `${prefix}_child`; tracked.add(uid);
    const claims = { role: 'child', familyId: 'test-family', childId: 'test-child', credentialVersion: 1 };
    const token = await localAdminAuth.createCustomToken(uid, claims);
    const first = await exchangeChildToken(token, async bound => { expect(bound.credentialVersion).toBe(1); });
    await expect(exchangeChildToken(token, async () => undefined)).rejects.toThrow('already used');
    const next = await localAdminAuth.createCustomToken(uid, { ...claims, credentialVersion: 2 });
    const second = await exchangeChildToken(next, async () => undefined);
    expect((await localAdminAuth.verifyIdToken(first.token)).credentialVersion).toBe(1);
    expect((await localAdminAuth.verifyIdToken(second.token)).credentialVersion).toBe(2);
    await localAdminAuth.revokeRefreshTokens(uid);
    await expect(localAdminAuth.verifyIdToken(first.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
    await expect(localAdminAuth.verifyIdToken(second.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
  });

  it('rejects an invalidated child before creating a session and enforces expired tokens', async () => {
    const uid = `${prefix}_invalid_child`; tracked.add(uid);
    const claims = { role: 'child', familyId: 'test-family', childId: 'test-child', credentialVersion: 1 };
    const token = await localAdminAuth.createCustomToken(uid, claims);
    await expect(exchangeChildToken(token, async () => { throw new Error('Child suspended'); })).rejects.toThrow('suspended');
    expect(Number((await authPool().query('SELECT COUNT(*) AS count FROM haevn_auth_session WHERE "userId"=$1', [uid])).rows[0].count)).toBe(0);
    const expired = await localAdminAuth.createCustomToken(uid, claims);
    await authPool().query('UPDATE haevn_auth_exchange SET expires_at=NOW()-INTERVAL \'1 second\' WHERE uid=$1', [uid]);
    await expect(exchangeChildToken(expired, async () => undefined)).rejects.toThrow('expired');
  });

  it('disabled parents cannot obtain another session', async () => {
    const uid = `${prefix}_disabled`; tracked.add(uid);
    const email = `${prefix}-disabled@example.test`;
    await localAdminAuth.createUser({ uid, email, password: 'test-password-123', disabled: true });
    expect((await call('/sign-in/email', { email, password: 'test-password-123' })).status).toBe(401);
  });

  it('resets a password, revokes earlier sessions, and verifies email without sending real email', async () => {
    const email = `${prefix}-recovery@example.test`;
    const signup = await (await call('/sign-up/email', { email, password: 'before-reset-123', name: 'Recovery Test' })).json() as any;
    tracked.add(signup.user.id);
    const previousKey = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 'fixture-only-not-a-provider-key';
    let deliveredLink = '';
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const payload = JSON.parse(String(options?.body));
      deliveredLink = payload.text.split('\n\n')[1];
      return new Response(JSON.stringify({ id: 'synthetic-mail' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      expect((await call('/request-password-reset', { email, redirectTo: 'http://localhost:3101/?reset_password=1' })).status).toBe(200);
      const token = new URL(deliveredLink).pathname.split('/').at(-1)!;
      expect((await call('/reset-password', { token, newPassword: 'after-reset-456' })).status).toBe(200);
      await expect(localAdminAuth.verifyIdToken(signup.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
      expect((await call('/sign-in/email', { email, password: 'before-reset-123' })).status).toBe(401);
      const signinResponse = await call('/sign-in/email', { email, password: 'after-reset-456' });
      expect(signinResponse.status, await signinResponse.clone().text()).toBe(200);
      const signin = await signinResponse.json() as any;
      expect(signin.user.id).toBe(signup.user.id);
      expect((await call('/send-verification-email', { email, callbackURL: 'http://localhost:3101/' }, signin.token)).status).toBe(200);
      const verification = new URL(deliveredLink);
      expect((await call(`/verify-email${verification.search}`)).status).toBe(302);
      expect((await localAdminAuth.verifyIdToken(signin.token)).email_verified).toBe(true);
    } finally {
      transport.mockRestore();
      if (previousKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = previousKey;
    }
  });

  it('expires sessions according to the database and persists login rate limits', async () => {
    const email = `${prefix}-expire@example.test`;
    const signup = await (await call('/sign-up/email', { email, password: 'expire-password-123', name: 'Expiry Test' })).json() as any;
    tracked.add(signup.user.id);
    await authPool().query('UPDATE haevn_auth_session SET "expiresAt"=NOW()-INTERVAL \'1 second\' WHERE "userId"=$1', [signup.user.id]);
    await expect(localAdminAuth.verifyIdToken(signup.token)).rejects.toMatchObject({ code: 'auth/invalid-id-token' });
    let response!: Response;
    const ip = `198.51.${randomInt(256)}.${randomInt(1, 255)}`;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      response = await (await getLocalAuth()).handler(new Request('http://localhost:3101/api/auth/sign-in/email', {
        method: 'POST', headers: { Origin: 'http://localhost:3101', 'Content-Type': 'application/json', 'x-haevn-client-ip': ip },
        body: JSON.stringify({ email, password: 'wrong-password' }),
      }));
    }
    expect(response.status).toBe(429);
  });
});
