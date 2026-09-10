import express from 'express';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPostgresStore } from '../src/postgres';

const context = vi.hoisted(() => ({ database: undefined as any }));
vi.mock('../src/admin', () => ({
  get adminDb() { return context.database; },
  adminAuth: { verifyIdToken: async (token: string) => {
    if (token === 'owner' || token === 'adult' || token === 'outsider') return { uid: token, role: 'parent', email: `${token}@example.test` };
    if (token === 'kid') return { uid: 'child_kid', role: 'child', childId: 'kid', familyId: 'family_owner', credentialVersion: 1 };
    throw new Error('Invalid test token');
  } },
}));
import dataRouter from '../src/routes/data';
import { errorHandler } from '../src/http';

describe.skipIf(!process.env.HAEVN_DATA_TEST_DATABASE_URL)('Hostinger family data privacy and writes', () => {
  let server: Server;
  let origin: string;
  let mutation = 0;
  const familyId = 'family_owner';
  const path = (kind: string, id: string) => `families/${familyId}/${kind}/${id}`;
  const request = async (token: string, operations?: any[], id?: string) => {
    const response = await fetch(`${origin}/api/families/${familyId}/${operations ? 'data' : 'state'}`, {
      method: operations ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(operations ? { body: JSON.stringify({ mutationId: id || `test_mutation_${String(++mutation).padStart(8, '0')}`, operations }) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const video = (id = 'video') => ({ id, senderId: 'owner', sender: { id: 'owner', role: 'parent' }, recipientIds: ['kid'], recipients: [{ id: 'kid', role: 'child' }], comments: [], contentGeneration: 2, title: 'Lesson', mediaReference: `${familyId}/fixture.mp4` });
  beforeAll(async () => {
    const url = process.env.HAEVN_DATA_TEST_DATABASE_URL!;
    if (!new URL(url).pathname.endsWith('/haevn_data_test')) throw new Error('Refusing to run destructive test fixture outside the dedicated test database.');
    context.database = createPostgresStore(url);
    await context.database.initialize();
    const app = express(); app.use(express.json()); app.use(dataRouter); app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as any).port}`;
  }, 60000);
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await context.database?.terminate();
  });
  beforeEach(async () => {
    await context.database.pool.query('TRUNCATE haevn_documents');
    const batch = context.database.batch();
    batch.set(context.database.doc(`families/${familyId}`), { id: familyId, ownerId: 'owner', schemaVersion: 2, contentGeneration: 2, name: 'Family', members: [{ id: 'owner', parentPin: 'private' }], privateCredentials: { secret: 'never' } });
    for (const id of ['owner', 'adult', 'kid']) batch.set(context.database.doc(path('members', id)), { id, role: id === 'kid' ? 'child' : 'parent', status: 'active', credentialVersion: 1, email: `${id}@example.test` });
    batch.set(context.database.doc(path('videos', 'video')), video());
    batch.set(context.database.doc(path('videos', 'unassigned')), { ...video('unassigned'), recipientIds: [], comments: [{ text: 'Legacy private note' }] });
    batch.set(context.database.doc(path('videoNotes', 'video')), { comments: [{ text: 'Adults only' }], contentGeneration: 2 });
    batch.set(context.database.doc(path('privateCredentials', 'kid')), { lookup: 'secret' });
    batch.set(context.database.doc(path('data', 'appData')), { private: 'legacy' });
    await batch.commit();
  }, 60000);
  it('exposes children only their assigned content and own member, with no adult notes or private fields', async () => {
    const result = await request('kid');
    expect(result.status).toBe(200);
    expect(result.body.contentGeneration).toBe(2);
    expect(Object.keys(result.body.documents).sort()).toEqual([path('members', 'kid'), path('videos', 'video')].sort());
    expect(JSON.stringify(result.body)).not.toContain('Adults only');
    expect(JSON.stringify(result.body)).not.toContain('Legacy private');
    const parent = await request('owner');
    expect(parent.body.documents[`families/${familyId}`].privateCredentials).toBeUndefined();
    expect(JSON.stringify(parent.body)).not.toContain('parentPin');
    expect(parent.body.documents[path('videoNotes', 'video')].comments).toHaveLength(1);
    expect((await request('outsider')).status).toBe(403);
  }, 60000);
  it('allows an own pending child wish but rejects parent changes and wishes for another child', async () => {
    const wish = { id: 'wish', text: 'Dinosaurs', status: 'pending', author: { id: 'kid' }, authorId: 'kid', authorName: 'Kid', contentGeneration: 2 };
    expect((await request('kid', [{ path: path('wishes', 'wish'), data: wish, merge: true }])).status).toBe(200);
    expect((await request('kid', [{ path: path('wishes', 'wish'), data: { ...wish, status: 'fulfilled' }, merge: true }])).status).toBe(403);
    expect((await request('kid', [{ path: path('videos', 'new'), data: video('new') }])).status).toBe(403);
    expect((await request('kid', [{ path: path('wishes', 'other'), data: { ...wish, id: 'other', authorId: 'other' } }])).status).toBe(403);
  }, 60000);
  it('commits video and adult notes atomically and retries a mutation without duplicate comments', async () => {
    const operations = [{ path: path('videos', 'new'), data: video('new'), merge: true },
      { path: path('videoNotes', 'new'), data: { comments: { $op: 'arrayUnion', values: [{ id: 'note', text: 'Parent note' }] }, contentGeneration: 2 }, merge: true }];
    expect((await request('owner', operations, 'repeat_mutation_123456')).status).toBe(200);
    expect((await request('owner', operations, 'repeat_mutation_123456')).status).toBe(200);
    expect((await context.database.doc(path('videoNotes', 'new')).get()).get('comments')).toHaveLength(1);
    const changed = [{ ...operations[0], data: { ...video('new'), title: 'Changed' } }];
    expect((await request('owner', changed, 'repeat_mutation_123456')).status).toBe(409);
    expect((await request('owner', [{ path: path('videos', 'no_partial'), data: video('no_partial') }, { path: path('privateCredentials', 'kid'), data: { lookup: 'attack' } }])).status).toBe(403);
    expect((await context.database.doc(path('videos', 'no_partial')).get()).exists).toBe(false);
  }, 60000);
  it('rejects stale offline generations, reset writes and revoked child sessions', async () => {
    expect((await request('owner', [{ path: path('videos', 'video'), data: { ...video(), contentGeneration: 1 } }])).status).toBe(409);
    await context.database.doc(`families/${familyId}`).update({ contentResetInProgress: true });
    expect((await request('owner', [{ path: path('videos', 'video'), data: video() }])).status).toBe(409);
    await context.database.doc(path('members', 'kid')).update({ credentialVersion: 2 });
    expect((await request('kid')).status).toBe(401);
  }, 60000);
  it('enforces owner sharing settings and rejects identities or private collection writes', async () => {
    await context.database.doc(`families/${familyId}`).update({ sharingRules: { adult: [] } });
    expect((await request('adult', [{ path: path('videos', 'video'), data: { title: 'Reassigned' }, merge: true }])).status).toBe(403);
    expect((await request('adult', [{ path: `families/${familyId}`, data: { sharingRules: {} }, update: true }])).status).toBe(403);
    expect((await request('owner', [{ path: path('videos', 'spoof'), data: { ...video('spoof'), senderId: 'outsider' } }])).status).toBe(403);
    expect((await request('owner', [{ path: 'users/outsider', data: { familyId } }])).status).toBe(403);
  }, 60000);
  it('rejects replacement saves that delete protected family or video assignment fields', async () => {
    const familyPath = `families/${familyId}`;
    const original = (await context.database.doc(familyPath).get()).data();
    expect((await request('owner', [{ path: familyPath, data: { name: 'Replacement' } }])).status).toBe(403);
    expect((await context.database.doc(familyPath).get()).data()).toEqual(original);
    const replacement: any = { ...video() };
    delete replacement.recipientIds;
    delete replacement.recipients;
    expect((await request('adult', [{ path: path('videos', 'video'), data: replacement }])).status).toBe(403);
    expect((await context.database.doc(path('videos', 'video')).get()).get('recipientIds')).toEqual(['kid']);
    expect((await request('owner', [{ path: familyPath, data: { name: 'Renamed' }, merge: true }])).status).toBe(200);
    expect((await context.database.doc(familyPath).get()).get('ownerId')).toBe('owner');
  }, 60000);
});
