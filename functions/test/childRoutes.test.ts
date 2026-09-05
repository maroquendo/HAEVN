import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  data: new Map<string, Record<string, unknown>>(),
  token: undefined as Record<string, unknown> | undefined,
  createCustomToken: vi.fn(async () => 'custom-child-token'),
  writes: vi.fn(),
}));
vi.mock('../src/admin', () => {
  const snapshot = (path: string) => ({
    exists: state.data.has(path),
    get: (field: string) => state.data.get(path)?.[field],
    data: () => state.data.get(path),
  });
  const ref = (path: string): any => ({
    path, id: path.split('/').at(-1),
    get: async () => snapshot(path),
    collection: (name: string) => ({ doc: (id: string) => ref(`${path}/${name}/${id}`) }),
    delete: async () => state.writes('delete', path),
  });
  const transaction = {
    get: async (reference: { path: string }) => snapshot(reference.path),
    getAll: async (...references: Array<{ path: string }>) => references.map(reference => snapshot(reference.path)),
    set: (...args: unknown[]) => state.writes('set', ...args),
    update: (...args: unknown[]) => state.writes('update', ...args),
    create: (...args: unknown[]) => state.writes('create', ...args),
    delete: (...args: unknown[]) => state.writes('delete', ...args),
  };
  return {
    adminDb: { doc: ref, runTransaction: async (handler: (value: unknown) => unknown) => handler(transaction) },
    adminAuth: { createCustomToken: state.createCustomToken, revokeRefreshTokens: vi.fn(async () => undefined) },
  };
});
import childrenRouter from '../src/routes/children';
import playbackRouter from '../src/routes/playback';
import sessionRouter from '../src/routes/session';
import { errorHandler } from '../src/http';
import { credentialLookup } from '../src/security';

describe('child HTTP authentication and interaction contracts', () => {
  let server: Server;
  let baseUrl: string;
  const familyPath = 'families/family-a';
  const memberPath = `${familyPath}/members/child-a`;
  const childToken = { uid: 'child-auth-a', role: 'child', familyId: 'family-a', childId: 'child-a', credentialVersion: 3 };
  const call = async (path: string, body: unknown, method = 'POST') => {
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  beforeAll(async () => {
    process.env.CHILD_LOGIN_PEPPER = 'test-only-pepper-at-least-32-characters';
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { (request as any).authToken = state.token; next(); });
    app.use(childrenRouter, playbackRouter, sessionRouter, errorHandler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  beforeEach(() => {
    state.data.clear(); state.token = undefined; state.writes.mockClear(); state.createCustomToken.mockClear();
    const lookup = credentialLookup('Alex Smith', '123456');
    state.data.set(familyPath, { schemaVersion: 2, ownerId: 'owner', contentGeneration: 0 });
    state.data.set(`${familyPath}/members/owner`, { role: 'parent', status: 'active' });
    state.data.set(memberPath, { name: 'Alex Smith', role: 'child', status: 'active', credentialVersion: 3, authUid: 'child-auth-a' });
    state.data.set(`childCredentials/${lookup}`, { familyId: 'family-a', childId: 'child-a' });
    state.data.set(`${familyPath}/privateCredentials/child-a`, { lookup });
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it('requires the full parent-created name and PIN and normalizes case/whitespace only', async () => {
    const result = await call('/api/child-sessions', { firstName: '  ALEX  Smith ', pin: '123456' });
    expect(result.status).toBe(200);
    expect(state.createCustomToken).toHaveBeenCalledWith('child-auth-a', { role: 'child', familyId: 'family-a', childId: 'child-a', credentialVersion: 3 });
    expect((await call('/api/child-sessions', { firstName: 'Alex', pin: '123456' })).status).toBe(401);
    expect((await call('/api/child-sessions', { firstName: 'Alex Smith', pin: '999999' })).status).toBe(401);
  });
  it('rejects an uncreated, suspended, or removed child even with a leftover credential', async () => {
    for (const member of [undefined, { role: 'child', name: 'Alex Smith', credentialVersion: 3 }, { role: 'child', name: 'Alex Smith', status: 'active', suspended: true }, { role: 'child', name: 'Alex Smith', status: 'active', deletionPending: true }]) {
      if (member) state.data.set(memberPath, member); else state.data.delete(memberPath);
      expect((await call('/api/child-sessions', { firstName: 'Alex Smith', pin: '123456' })).status).toBe(401);
    }
    expect(state.createCustomToken).not.toHaveBeenCalled();
  });
  it('rejects an obsolete lookup and malformed credential version', async () => {
    state.data.set(`${familyPath}/privateCredentials/child-a`, { lookup: 'replacement' });
    expect((await call('/api/child-sessions', { firstName: 'Alex Smith', pin: '123456' })).status).toBe(401);
    state.data.set(`${familyPath}/privateCredentials/child-a`, { lookup: credentialLookup('Alex Smith', '123456') });
    state.data.get(memberPath)!.credentialVersion = 0;
    expect((await call('/api/child-sessions', { firstName: 'Alex Smith', pin: '123456' })).status).toBe(401);
  });
  it('does not let the child suspension endpoint target an adult or the owner', async () => {
    state.token = { uid: 'owner' };
    const result = await call('/api/families/family-a/children/owner/suspension', { suspended: true }, 'PUT');
    expect(result.status).toBe(404);
    expect(state.writes).not.toHaveBeenCalled();
  });
  it('rejects child comment creation and rewrites at the API boundary', async () => {
    state.token = childToken;
    for (const comments of [[], [{ text: 'New comment' }]]) {
      const result = await call('/api/families/family-a/videos/video-a/interaction', { contentGeneration: 0, comments }, 'PUT');
      expect(result).toMatchObject({ status: 403, body: { code: 'child_comments_disabled' } });
    }
    expect(state.writes).not.toHaveBeenCalled();
  });
  it('does not accept a child token with a parent uid or a stale version', async () => {
    state.token = { ...childToken, uid: 'owner' };
    expect((await call('/api/families/family-a/children', { name: 'New Child' })).status).toBe(403);
    state.token = { ...childToken, credentialVersion: 2 };
    expect((await call('/api/families/family-a/videos/video-a/interaction', { contentGeneration: 0, userReaction: 'love' }, 'PUT')).status).toBe(401);
  });
  it('does not expose a family through bootstrap to a suspended adult with a leftover mapping', async () => {
    state.token = { uid: 'owner' };
    state.data.set('users/owner', { familyId: 'family-a' });
    state.data.set(`${familyPath}/members/owner`, { role: 'parent', status: 'active', suspended: true });
    expect((await call('/api/families/bootstrap', {})).status).toBe(403);
  });
});
