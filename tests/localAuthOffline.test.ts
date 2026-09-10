// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const clearData = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../services/localStore', () => ({ clearLocalDataForUser: clearData }));
const user = { uid: 'offline-parent', email: 'parent@example.test', displayName: 'Parent', emailVerified: true, photoURL: null };
const identityKey = 'haevn_local_identity_v1';
const tokenKey = 'haevn_local_session_v1';
const events: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
const seed = (expiresAt = Date.now() + 3600000) => {
  localStorage.setItem(tokenKey, 'stored-token');
  localStorage.setItem(identityKey, JSON.stringify({ version: 1, token: 'stored-token', user, verifiedAt: Date.now() - 1000, expiresAt }));
};
const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); localStorage.clear();
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    events.push({ type, listener }); add(type, listener, options);
  });
});
afterEach(() => {
  events.splice(0).forEach(({ type, listener }) => window.removeEventListener(type, listener));
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('bounded offline identity restoration', () => {
  it('restores a recently verified identity on network loss without a logout or cache purge', async () => {
    seed();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Network unavailable'); }));
    const service = await import('../services/firebase');
    const changed = vi.fn();
    const unsubscribe = service.onAuthStateChanged(service.auth, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(changed.mock.calls[0][0]?.uid).toBe(user.uid);
    expect(service.isOfflineAuthAllowed()).toBe(true);
    expect(await service.auth.currentUser!.getIdToken()).toBe('stored-token');
    expect(clearData).not.toHaveBeenCalled();
    expect(localStorage.getItem(tokenKey)).toBe('stored-token');
    unsubscribe();
  });

  it('never restores an expired cache', async () => {
    seed(Date.now() - 1);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Network unavailable'); }));
    const service = await import('../services/firebase');
    const changed = vi.fn();
    const unsubscribe = service.onAuthStateChanged(service.auth, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(null));
    expect(service.auth.currentUser).toBeNull();
    expect(service.isOfflineAuthAllowed()).toBe(false);
    // Expiry preserves unsent data for a later successful sign-in.
    expect(clearData).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('never restores an identity cache belonging to a different token', async () => {
    seed(); localStorage.setItem(tokenKey, 'different-token');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Network unavailable'); }));
    const service = await import('../services/firebase');
    const changed = vi.fn();
    const unsubscribe = service.onAuthStateChanged(service.auth, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(null));
    expect(service.isOfflineAuthAllowed()).toBe(false);
    unsubscribe();
  });

  it('purges cached access when the server rejects a formerly valid offline session', async () => {
    seed();
    const fetcher = vi.fn(async () => { throw new TypeError('Network unavailable'); });
    vi.stubGlobal('fetch', fetcher);
    const service = await import('../services/firebase');
    const changed = vi.fn();
    const unsubscribe = service.onAuthStateChanged(service.auth, changed);
    await vi.waitFor(() => expect(service.auth.currentUser?.uid).toBe(user.uid));
    fetcher.mockImplementation(async () => response({ error: 'Session revoked' }, 401) as never);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(service.auth.currentUser).toBeNull());
    expect(localStorage.getItem(tokenKey)).toBeNull();
    expect(localStorage.getItem(identityKey)).toBeNull();
    expect(clearData).toHaveBeenCalledWith(user.uid, { preservePending: false });
    expect(changed).toHaveBeenLastCalledWith(null);
    unsubscribe();
  });

  it('clamps a successful online verification to eight hours even when the server session lasts longer', async () => {
    localStorage.setItem(tokenKey, 'stored-token');
    vi.stubGlobal('fetch', vi.fn(async () => response({ user, claims: { exp: Math.floor(Date.now() / 1000) + 30 * 86400 } })));
    const service = await import('../services/firebase');
    const unsubscribe = service.onAuthStateChanged(service.auth, () => undefined);
    await vi.waitFor(() => expect(service.auth.currentUser?.uid).toBe(user.uid));
    const stored = JSON.parse(localStorage.getItem(identityKey)!);
    expect(stored.expiresAt - stored.verifiedAt).toBeLessThanOrEqual(8 * 3600000);
    expect(service.isOfflineAuthAllowed()).toBe(true);
    unsubscribe();
  });
});
