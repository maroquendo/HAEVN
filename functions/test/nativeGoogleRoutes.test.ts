import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ handler: vi.fn(), quota: vi.fn(), verify: vi.fn() }));
vi.mock('../src/admin', () => ({ adminDb: {}, adminAuth: {} }));
vi.mock('../src/localAuth', () => ({
  authAvailability: () => ({ google: true }), authBaseUrl: () => 'https://haevn.example.test',
  getLocalAuth: async () => ({ handler: state.handler }), localAdminAuth: { verifyIdToken: state.verify },
}));
vi.mock('../src/security', () => ({ consumeFixedWindowQuotas: state.quota, requestNetworkAddress: () => '192.0.2.42' }));
import router from '../src/routes/auth';
import { HttpError } from '../src/http';

let server: Server;
let base: string;
const idToken = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.signature';
const call = (body: unknown) => fetch(`${base}/api/auth/google/native`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
beforeAll(async () => {
  const app = express(); app.use(express.json()); app.use(router);
  app.use((error: any, _request: any, response: any, _next: any) => response.status(error.status || 500).json({ code: error.code }));
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(() => {
  vi.clearAllMocks(); state.quota.mockResolvedValue(undefined);
  state.verify.mockResolvedValue({ uid: 'imported-parent' });
  state.handler.mockImplementation(async () => new Response(JSON.stringify({ token: 'local-session', user: { id: 'imported-parent' } }), { headers: { 'Content-Type': 'application/json' } }));
});
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

describe('native Google sign-in boundary', () => {
  it('forwards only the bounded token to the configured Google verifier', async () => {
    const response = await call({ idToken });
    expect(response.status).toBe(200);
    const forwarded = state.handler.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe('https://haevn.example.test/api/auth/sign-in/social');
    expect(await forwarded.json()).toEqual({ provider: 'google', idToken: { token: idToken } });
    expect(state.quota).toHaveBeenCalledWith([{ scope: 'google-native\u0000192.0.2.42', limit: 10, windowMs: 60_000 }]);
    expect((await response.json()).user.id).toBe('imported-parent');
  });

  it('rejects malformed, oversized and identity-injection requests before verification', async () => {
    for (const body of [{ idToken: 'not-a-token' }, { idToken: 'x'.repeat(8193) }, { idToken, uid: 'attacker-chosen-user' }, { idToken, provider: 'another-provider' }]) {
      expect((await call(body)).status).toBe(400);
    }
    expect(state.handler).not.toHaveBeenCalled();
  });

  it('rejects exhausted quota and invalid tokens without publishing a session', async () => {
    state.quota.mockRejectedValueOnce(new HttpError(429, 'Try later', 'rate_limited'));
    expect((await call({ idToken })).status).toBe(429);
    expect(state.handler).not.toHaveBeenCalled();
    state.handler.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'INVALID_TOKEN' }), { status: 401 }));
    expect((await call({ idToken })).status).toBe(401);
    expect(state.verify).not.toHaveBeenCalled();
  });
});
