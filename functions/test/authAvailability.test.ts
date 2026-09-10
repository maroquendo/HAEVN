import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock('../src/admin', () => ({ adminAuth: { verifyIdToken: state.verify }, adminDb: {} }));
import { optionalAuth, requireAuth } from '../src/http';

describe('authentication availability versus revocation', () => {
  beforeEach(() => vi.resetAllMocks());
  const run = async (required = false, bearer = true) => {
    const next = vi.fn();
    const request: any = { header: () => bearer ? 'Bearer existing-session' : undefined };
    await (required ? requireAuth : optionalAuth)(request, {} as any, next);
    return { request, next };
  };
  it('returns a retryable outage rather than telling offline clients their session was revoked', async () => {
    state.verify.mockRejectedValue(Object.assign(new Error('Private database connection failed'), { code: 'ECONNREFUSED' }));
    const { next } = await run(true);
    expect(next.mock.calls[0][0]).toMatchObject({ status: 503, code: 'auth_unavailable' });
    expect(next.mock.calls[0][0].message).not.toContain('Private database');
  });
  it('continues rejecting expired, disabled and revoked identities', async () => {
    for (const code of ['auth/invalid-id-token', 'auth/user-disabled', 'auth/id-token-revoked']) {
      state.verify.mockRejectedValue(Object.assign(new Error('Invalid identity'), { code }));
      expect((await run(true)).next.mock.calls[0][0]).toMatchObject({ status: 401, code: 'invalid_auth_token' });
    }
  });
  it('allows a verified identity and rejects a missing required identity', async () => {
    state.verify.mockResolvedValue({ uid: 'test-parent' });
    const allowed = await run(true);
    expect(allowed.request.authToken.uid).toBe('test-parent');
    expect(allowed.next).toHaveBeenCalledWith();
    expect((await run(true, false)).next.mock.calls[0][0]).toMatchObject({ status: 401, code: 'auth_required' });
  });
});
