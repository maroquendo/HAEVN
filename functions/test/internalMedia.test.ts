import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPostgresStore, Timestamp, type PostgresStore } from '../src/postgres';

// Live database tests may traverse an SSH tunnel; local production calls do not.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const state = vi.hoisted(() => ({ db: undefined as any, verify: vi.fn() }));
vi.mock('../src/admin', () => ({
  get adminDb() { return state.db; }, adminAuth: { verifyIdToken: state.verify },
}));
import internalMediaRouter, { mediaQuotaDocumentId } from '../src/routes/internalMedia';

const secret = 'test-internal-service-secret-at-least-32-characters';
const parent = { uid: 'parent-a', email: 'parent@example.com', claims: { role: 'parent' } };
const secondParent = { uid: 'parent-b', email: 'second@example.com', claims: { role: 'parent' } };
const child = { uid: 'child-auth-a', email: null, claims: {
  role: 'child', childId: 'child-a', familyId: 'family-a', credentialVersion: 3,
} };
let server: Server;
let baseUrl: string;
const call = async (path: string, body: unknown = {}, providedSecret: string | null = secret) => {
  const response = await fetch(`${baseUrl}/internal/media/${path}`, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', ...(providedSecret !== null ? { 'X-HAEVN-Internal-Secret': providedSecret } : {}),
    }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
};

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '32kb', strict: true }));
  app.use('/internal/media', internalMediaRouter);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(() => {
  vi.stubEnv('MEDIA_INTERNAL_API_SECRET', secret);
  state.verify.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

describe('private media control trust boundary', () => {
  it('rejects absent and wrong secrets before reading credentials or the database', async () => {
    for (const value of [null, '', 'wrong-secret']) {
      const response = await call('verify-session', { token: 'do-not-read' }, value);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Private service authentication is required.', code: 'internal_auth_required' });
    }
    expect(state.verify).not.toHaveBeenCalled();
  });
  it('fails closed when the service secret has not been configured', async () => {
    vi.stubEnv('MEDIA_INTERNAL_API_SECRET', 'too-short');
    expect((await call('health')).status).toBe(503);
  });
  it('verifies the actual session and returns only the principal fields needed by Python', async () => {
    state.verify.mockResolvedValue({ uid: parent.uid, email: parent.email, role: 'parent', email_verified: true,
      sub: parent.uid, iat: 10, exp: 20, provider_private_data: 'must-not-return' });
    const response = await call('verify-session', { token: 'opaque-local-session' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ principal: { uid: parent.uid, email: parent.email,
      claims: { role: 'parent', email_verified: true } } });
    expect(state.verify).toHaveBeenCalledWith('opaque-local-session', true);
  });
  it('distinguishes invalid sessions from database failure without exposing provider errors', async () => {
    state.verify.mockRejectedValue(Object.assign(new Error('private-session-detail'), { code: 'auth/invalid-id-token' }));
    expect((await call('verify-session', { token: 'opaque-local-session' })).status).toBe(401);
    state.verify.mockRejectedValue(Object.assign(new Error('private-database-query'), { code: 'ECONNREFUSED' }));
    const failed = await call('verify-session', { token: 'opaque-local-session' });
    expect(failed.status).toBe(503);
    expect(JSON.stringify(failed.body)).not.toContain('private-database-query');
  });
  it('rejects unsafe identifiers and caller-controlled authentication bypass fields', async () => {
    expect((await call('family', { principal: { ...parent, authentication_disabled: true }, familyId: 'family-a' })).status).toBe(400);
    expect((await call('video-access', { principal: parent, familyId: 'family-a', videoId: '../secrets', mediaReference: 'family-a/video.mp4' })).status).toBe(400);
    expect((await call('content-state', { familyId: 'family-a', contentGeneration: true })).status).toBe(400);
  });
});

const databaseUrl = process.env.HAEVN_MEDIA_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('private media PostgreSQL integration', () => {
  let store: PostgresStore;
  const familyPath = 'families/family-a';
  const memberPath = `${familyPath}/members/child-a`;
  const videoPath = `${familyPath}/videos/video-a`;
  const videoBody = { principal: child, familyId: 'family-a', videoId: 'video-a', mediaReference: 'family-a/video_g2_unique.mp4' };
  const quotaBody = { principal: parent, familyId: 'family-a', operation: 'download' };
  const quotaPath = (scope: string, value: string) => `apiRateLimits/${mediaQuotaDocumentId('download', scope, value)}`;
  beforeAll(async () => {
    // This suite has its own disposable database and never truncates the document
    // adapter suite's database or any application database.
    if (new URL(databaseUrl!).pathname !== '/haevn_media_test') throw new Error('Use the isolated haevn_media_test database.');
    store = createPostgresStore(databaseUrl!, { max: 12 });
    state.db = store;
    await store.initialize();
  });
  beforeEach(async () => {
    await store.pool.query('TRUNCATE TABLE haevn_documents');
    const batch = store.batch();
    batch.set(store.doc(familyPath), { schemaVersion: 2, ownerId: parent.uid, contentGeneration: 2 });
    for (const adult of [parent, secondParent]) {
      batch.set(store.doc(`${familyPath}/members/${adult.uid}`), { role: 'parent', status: 'active' });
      batch.set(store.doc(`users/${adult.uid}`), { familyId: 'family-a', role: 'parent' });
    }
    batch.set(store.doc(memberPath), { role: 'child', status: 'active', credentialVersion: 3, authUid: child.uid });
    batch.set(store.doc(videoPath), { recipientIds: ['child-a'], mediaReference: videoBody.mediaReference, contentGeneration: 2 });
    await batch.commit();
    vi.stubEnv('MEDIA_DOWNLOAD_USER_QUOTA_LIMIT', '2');
    vi.stubEnv('MEDIA_DOWNLOAD_FAMILY_QUOTA_LIMIT', '3');
    vi.stubEnv('MEDIA_DOWNLOAD_QUOTA_WINDOW_SECONDS', '3600');
  });
  afterAll(async () => {
    if (store) {
      await store.pool.query('TRUNCATE TABLE haevn_documents');
      await store.terminate();
    }
    state.db = undefined;
  });

  it('discovers mapped parent and claimed child families but rereads normalized membership', async () => {
    expect((await call('family', { principal: parent })).body).toEqual({ familyId: 'family-a' });
    expect((await call('family', { principal: child })).body).toEqual({ familyId: 'family-a' });
    await store.doc(`${familyPath}/members/${parent.uid}`).update({ suspended: true });
    expect((await call('family', { principal: parent })).status).toBe(403);
    await store.doc(memberPath).update({ credentialVersion: 4 });
    expect((await call('family', { principal: child })).status).toBe(401);
  });
  it('does not let claims override the principal uid or cross a family boundary', async () => {
    const forged = { uid: 'nonmember', email: null, claims: { role: 'parent', uid: parent.uid } };
    expect((await call('family', { principal: forged, familyId: 'family-a' })).status).toBe(403);
    expect((await call('family', { principal: child, familyId: 'other-family' })).status).toBe(403);
  });
  it('rejects absent, reset, deleted or changed family content and malformed generations', async () => {
    expect((await call('content-state', { familyId: 'family-a', contentGeneration: 2 })).body).toEqual({ contentGeneration: 2 });
    expect((await call('content-state', { familyId: 'missing', contentGeneration: 2 })).status).toBe(409);
    expect((await call('content-state', { familyId: 'family-a', contentGeneration: 1 })).status).toBe(409);
    for (const changes of [{ contentResetInProgress: true }, { contentResetInProgress: false, deletionPending: true },
      { deletionPending: false, contentGeneration: '2' }]) {
      await store.doc(familyPath).update(changes);
      expect((await call('content-state', { familyId: 'family-a', contentGeneration: 2 })).status)
        .toBe('contentGeneration' in changes ? 503 : 409);
    }
  });
  it('checks assignment, exact media identity and current content on every playback authorization', async () => {
    expect((await call('video-access', videoBody)).body).toEqual({ allowed: true });
    expect((await call('video-access', { ...videoBody, mediaReference: 'other-family/video_g2_unique.mp4' })).status).toBe(403);
    await store.doc(videoPath).update({ recipientIds: [] });
    expect((await call('video-access', videoBody)).status).toBe(403);
    expect((await call('video-access', { ...videoBody, principal: parent })).status).toBe(200);
    await store.doc(videoPath).update({ recipientIds: ['child-a'], contentGeneration: 1 });
    expect((await call('video-access', videoBody)).status).toBe(409);
    await store.doc(videoPath).delete();
    expect((await call('video-access', videoBody)).status).toBe(404);
  });
  it('revokes previously accepted playback after member removal or family reset', async () => {
    expect((await call('video-access', videoBody)).status).toBe(200);
    await store.doc(memberPath).update({ suspended: true });
    expect((await call('video-access', videoBody)).status).toBe(401);
    await store.doc(memberPath).update({ suspended: false });
    await store.doc(familyPath).update({ contentResetInProgress: true });
    expect((await call('video-access', videoBody)).status).toBe(409);
  });
  it('charges concurrent user and family quotas atomically with no partial rejected charges', async () => {
    const results = await Promise.all(Array.from({ length: 16 }, () => call('consume-quota', quotaBody)));
    expect(results.filter(result => result.status === 200)).toHaveLength(2);
    expect(results.filter(result => result.status === 429)).toHaveLength(14);
    expect((await store.doc(quotaPath('user', parent.uid)).get()).get('count')).toBe(2);
    expect((await store.doc(quotaPath('family', 'family-a')).get()).get('count')).toBe(2);
    expect((await call('consume-quota', { ...quotaBody, principal: secondParent })).status).toBe(200);
    const blocked = await call('consume-quota', { ...quotaBody, principal: secondParent });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(3500);
    expect(blocked.body.retryAfterSeconds).toBe(Number(blocked.headers.get('Retry-After')));
    expect((await store.doc(quotaPath('user', secondParent.uid)).get()).get('count')).toBe(1);
    expect((await store.doc(quotaPath('family', 'family-a')).get()).get('count')).toBe(3);
  });
  it('renews expired quota windows and rejects malformed or future state without charging', async () => {
    const quota = store.doc(quotaPath('user', parent.uid));
    await quota.set({ count: 100, windowStartedAt: Timestamp.fromMillis(Date.now() - 3_700_000) });
    expect((await call('consume-quota', quotaBody)).status).toBe(200);
    expect((await quota.get()).get('count')).toBe(1);
    for (const value of [{ count: '1', windowStartedAt: Timestamp.now() },
      { count: 1, windowStartedAt: Timestamp.fromMillis(Date.now() + 120_000) }]) {
      await quota.set(value);
      expect((await call('consume-quota', quotaBody)).status).toBe(503);
      expect((await store.doc(quotaPath('family', 'family-a')).get()).get('count')).toBe(1);
    }
  });
  it('forbids child processing and suspended parents before quota writes', async () => {
    expect((await call('consume-quota', { ...quotaBody, principal: child })).status).toBe(403);
    await store.doc(`${familyPath}/members/${parent.uid}`).update({ suspended: true });
    expect((await call('consume-quota', quotaBody)).status).toBe(403);
    expect((await store.collection('apiRateLimits').get()).size).toBe(0);
  });
  it('probes the actual database and reports a sanitized unavailable result on failure', async () => {
    expect((await call('health')).body).toEqual({ ready: true });
    const query = vi.spyOn(store, 'readDocument').mockRejectedValue(new Error('private SQL connection details'));
    try {
      const response = await call('health');
      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain('private SQL');
    } finally { query.mockRestore(); }
  });
});
