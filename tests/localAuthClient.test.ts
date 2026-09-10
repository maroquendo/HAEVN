// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const clearData = vi.hoisted(() => vi.fn(async () => undefined));
const native = vi.hoisted(() => ({ isNativePlatform: vi.fn(() => false), google: vi.fn(), signOut: vi.fn(async () => undefined) }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: native.isNativePlatform } }));
vi.mock('@capacitor-firebase/authentication', () => ({ FirebaseAuthentication: { signInWithGoogle: native.google, signOut: native.signOut } }));
vi.mock('../services/localStore', () => ({ clearLocalDataForUser: clearData }));
import { auth, onAuthStateChanged, signInChildWithCustomToken, signInWithEmail, signInWithGoogle, signOut, sendPasswordReset } from '../services/firebase';

const key = 'haevn_local_session_v1';
const parent = { uid: 'parent-new', email: 'parent@example.test', displayName: 'Parent', emailVerified: true, photoURL: null };
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); native.isNativePlatform.mockReturnValue(false); });
afterEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ status: true })));
  await signOut();
  vi.unstubAllGlobals();
});

describe('local session client', () => {
  it('exchanges only the native Google ID token for the imported local account', async () => {
    native.isNativePlatform.mockReturnValue(true);
    native.google.mockResolvedValue({ credential: { idToken: 'provider-token', accessToken: 'must-not-send' }, user: { uid: 'must-not-trust' } });
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => json({ token: 'local-google-session', user: parent }));
    vi.stubGlobal('fetch', fetch);
    const user = await signInWithGoogle();
    expect(native.google).toHaveBeenCalledWith({ skipNativeAuth: true });
    expect(fetch.mock.calls[0][0]).toContain('/api/auth/google/native');
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ idToken: 'provider-token' });
    expect(user.uid).toBe(parent.uid);
    expect(await user.getIdToken()).toBe('local-google-session');
    await signOut();
    expect(native.signOut).toHaveBeenCalled();
  });

  it('keeps native cancellation or missing provider credentials signed out', async () => {
    native.isNativePlatform.mockReturnValue(true);
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    native.google.mockRejectedValueOnce(new Error('Google sign-in cancelled'));
    await expect(signInWithGoogle()).rejects.toThrow('cancelled');
    native.google.mockResolvedValueOnce({ credential: null });
    await expect(signInWithGoogle()).rejects.toThrow('usable sign-in credential');
    expect(fetch).not.toHaveBeenCalled();
    expect(auth.currentUser).toBeNull();
  });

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
