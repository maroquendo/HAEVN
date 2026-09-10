// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const clearData = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../services/localStore', () => ({ clearLocalDataForUser: clearData }));
import { auth, onAuthStateChanged, signInChildWithCustomToken, signInWithEmail, signOut, sendPasswordReset } from '../services/firebase';

const key = 'haevn_local_session_v1';
const parent = { uid: 'parent-new', email: 'parent@example.test', displayName: 'Parent', emailVerified: true, photoURL: null };
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ status: true })));
  await signOut();
  vi.unstubAllGlobals();
});

describe('local session client', () => {
  it('does not let an earlier saved-session request overwrite a new sign-in', async () => {
    localStorage.setItem(key, 'old-token');
    let restore!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/session')
      ? new Promise<Response>(resolve => { restore = resolve; })
      : Promise.resolve(json({ token: 'new-token', user: parent }))));
    const listener = vi.fn();
    const unsubscribe = onAuthStateChanged(auth, listener);
    const signedIn = await signInWithEmail('parent@example.test', 'password-123');
    expect(signedIn.uid).toBe('parent-new');
    restore(json({ user: { ...parent, uid: 'parent-old' } }));
    await vi.waitFor(() => expect(localStorage.getItem(key)).toBe('new-token'));
    expect(auth.currentUser?.uid).toBe('parent-new');
    expect(await auth.currentUser!.getIdToken()).toBe('new-token');
    unsubscribe();
  });

  it('clears the previous account data before publishing a child session', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/child-exchange')
      ? json({ token: 'child-token', user: { ...parent, uid: 'child-one', email: null } })
      : json({ token: 'parent-token', user: parent })));
    await signInWithEmail('parent@example.test', 'password-123');
    const events: unknown[] = [];
    const changed = (event: Event) => { events.push((event as CustomEvent).detail); };
    window.addEventListener('haevn-auth-changing', changed);
    await signInChildWithCustomToken('opaque-one-use-token');
    expect(clearData).toHaveBeenCalledWith('parent-new', { preservePending: false });
    expect(events).toContainEqual({ uid: 'parent-new', nextUid: 'child-one' });
    expect(auth.currentUser?.uid).toBe('child-one');
    window.removeEventListener('haevn-auth-changing', changed);
  });

  it('revokes local access immediately when sign-out cannot reach the server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ token: 'parent-token', user: parent })));
    await signInWithEmail('parent@example.test', 'password-123');
    const previousUser = auth.currentUser!;
    vi.stubGlobal('fetch', vi.fn(async () => {
      expect(auth.currentUser).toBeNull();
      expect(localStorage.getItem(key)).toBeNull();
      throw new TypeError('Network unavailable');
    }));
    await expect(signOut()).rejects.toThrow('Network unavailable');
    await expect(previousUser.getIdToken()).rejects.toThrow('ended');
    expect(clearData).toHaveBeenCalledWith('parent-new', { preservePending: false });
  });

  it('reports unavailable recovery email instead of pretending that a message was sent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Password reset emails are not available yet.', code: 'email_unavailable' }, 503)));
    await expect(sendPasswordReset('parent@example.test')).rejects.toMatchObject({ code: 'email_unavailable', status: 503 });
  });

  it('retains pending saves when the same parent signs in again with a fresh token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ token: 'parent-token', user: parent })));
    await signInWithEmail('parent@example.test', 'password-123');
    clearData.mockClear();
    const changed = vi.fn(); window.addEventListener('haevn-auth-changing', changed);
    vi.stubGlobal('fetch', vi.fn(async () => json({ token: 'replacement-token', user: parent })));
    await signInWithEmail('parent@example.test', 'password-123');
    expect(clearData).toHaveBeenCalledWith('parent-new', { preservePending: true });
    expect(changed.mock.calls[0][0].detail).toEqual({ uid: 'parent-new', nextUid: 'parent-new', preservePending: true });
    expect(await auth.currentUser!.getIdToken()).toBe('replacement-token');
    window.removeEventListener('haevn-auth-changing', changed);
  });
});
