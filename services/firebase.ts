// Existing import path retained while authentication is hosted on HAEVN.
import { Capacitor } from '@capacitor/core';
import type { User } from '../types';
import { clearPendingRegistration, rememberPendingRegistration } from './registrationState';

const SESSION_KEY = 'haevn_local_session_v1';
const IDENTITY_KEY = 'haevn_local_identity_v1';
const FAMILY_SESSION_KEY = 'haevn_local_family_session_v1';
const OFFLINE_AUTH_TTL_MS = 8 * 60 * 60 * 1000;
const listeners = new Set<(user: LocalUser | null) => unknown>();
let bearerToken: string | null = null;
let revision = 0;
let ready: Promise<void> | undefined;
interface IdentityLease { version: 1; token: string; user: PublicUser; verifiedAt: number; expiresAt: number }
let identityLease: IdentityLease | null = null;

export interface AuthAvailability { google: boolean; passwordReset: boolean; emailVerification: boolean }
interface PublicUser { uid: string; email: string | null; emailVerified: boolean; displayName: string | null; photoURL: string | null }
export interface LocalUser extends PublicUser {
  getIdToken(forceRefresh?: boolean): Promise<string>;
  getIdTokenResult(forceRefresh?: boolean): Promise<{ claims: Record<string, unknown>; token: string }>;
  reload(): Promise<void>;
}
export const auth: { currentUser: LocalUser | null } = { currentUser: null };

const apiBase = (): string => {
  const configured = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/$/, '');
  if (Capacitor.isNativePlatform()) return (import.meta.env.VITE_NATIVE_API_BASE_URL || configured || 'https://gotohaevn.com').replace(/\/$/, '');
  return configured || (import.meta.env.DEV ? '' : 'https://gotohaevn.com');
};

const request = async <T>(path: string, body?: Record<string, unknown>, token?: string | null): Promise<T> => {
  const response = await fetch(`${apiBase()}/api/auth${path}`, {
    method: body ? 'POST' : 'GET', credentials: 'omit',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(payload?.message || payload?.error || 'HAEVN could not complete sign-in. Please try again.'), { status: response.status, code: payload?.code });
  if (!payload) throw new Error('HAEVN returned an unexpected response.');
  return payload as T;
};

const notify = () => listeners.forEach(listener => { void Promise.resolve(listener(auth.currentUser)).catch(error => console.error('Session listener failed.', error)); });
export const isOfflineAuthAllowed = (): boolean => Boolean(identityLease && auth.currentUser && bearerToken
  && identityLease.token === bearerToken && identityLease.user.uid === auth.currentUser.uid
  && identityLease.verifiedAt <= Date.now() + 60_000 && identityLease.expiresAt > Date.now());
const rememberIdentity = (user: LocalUser, token: string, claims?: Record<string, unknown>) => {
  const expiration = Number(claims?.exp) * 1000;
  if (!Number.isFinite(expiration) || expiration <= Date.now()) return;
  identityLease = { version: 1, token, user: { uid: user.uid, email: user.email, displayName: user.displayName, photoURL: user.photoURL, emailVerified: user.emailVerified },
    verifiedAt: Date.now(), expiresAt: Math.min(expiration, Date.now() + OFFLINE_AUTH_TTL_MS) };
  try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(identityLease)); } catch { /* Offline startup is unavailable when storage is disabled. */ }
};
const readIdentity = (token: string): IdentityLease | null => {
  try {
    const value = JSON.parse(localStorage.getItem(IDENTITY_KEY) || 'null');
    return value?.version === 1 && value.token === token && typeof value.user?.uid === 'string'
      && Number.isFinite(value.verifiedAt) && value.verifiedAt <= Date.now() + 60_000
      && Number.isFinite(value.expiresAt) && value.expiresAt > Date.now()
      && value.expiresAt <= value.verifiedAt + OFFLINE_AUTH_TTL_MS ? value : null;
  } catch { return null; }
};
const networkFailure = (error: any): boolean => error?.status >= 500 || error?.status === 408
  || (!error?.status && (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)));
const userFrom = (input: PublicUser | any): LocalUser => {
  const result: LocalUser = {
    uid: input.uid || input.id, email: input.email || null, emailVerified: input.emailVerified === true,
    displayName: input.displayName || input.name || null, photoURL: input.photoURL || input.image || null,
    async getIdToken(forceRefresh = false) {
      if (!bearerToken || auth.currentUser?.uid !== result.uid) throw new Error('Your session has ended. Sign in again.');
      if (forceRefresh) await result.reload();
      return bearerToken!;
    },
    async getIdTokenResult() {
      const token = await result.getIdToken();
      const session = await request<{ claims: Record<string, unknown> }>('/session', undefined, token);
      return { claims: session.claims, token };
    },
    async reload() {
      const token = await result.getIdToken();
      const session = await request<{ user: PublicUser; claims: Record<string, unknown> }>('/session', undefined, token);
      if (bearerToken === token && auth.currentUser?.uid === result.uid) { Object.assign(result, session.user); rememberIdentity(result, token, session.claims); }
    },
  };
  return result;
};

const announceAuthChange = (nextUid: string | null) => {
  let uid = auth.currentUser?.uid || identityLease?.user.uid || null;
  if (!uid) {
    try {
      const cached = JSON.parse(localStorage.getItem(IDENTITY_KEY) || 'null');
      if (cached?.version === 1 && typeof cached.user?.uid === 'string' && cached.token === localStorage.getItem(SESSION_KEY)) uid = cached.user.uid;
    } catch { /* Invalid cache is not an identity. */ }
  }
  const preservePending = Boolean(uid && uid === nextUid);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('haevn-auth-changing', { detail: { uid, nextUid, ...(preservePending ? { preservePending: true } : {}) } }));
  identityLease = null;
  try { localStorage.removeItem(IDENTITY_KEY); localStorage.removeItem(FAMILY_SESSION_KEY); } catch { /* Storage unavailable. */ }
  return uid;
};
const clearPreviousData = async (uid: string | null, preservePending = false): Promise<void> => {
  if (uid) await (await import('./localStore')).clearLocalDataForUser(uid, { preservePending });
};
const rememberSession = async (payload: { token: string; user: PublicUser | any; claims?: Record<string, unknown> }): Promise<LocalUser> => {
  if (!payload.token || !(payload.user?.uid || payload.user?.id)) throw new Error('HAEVN did not return a usable session.');
  const version = ++revision;
  const previousUid = announceAuthChange(payload.user.uid || payload.user.id);
  await clearPreviousData(previousUid, previousUid === (payload.user.uid || payload.user.id));
  if (version !== revision) throw new Error('The active account changed. Please sign in again.');
  bearerToken = payload.token; auth.currentUser = userFrom(payload.user);
  try { localStorage.setItem(SESSION_KEY, payload.token); } catch { /* Session works with unavailable browser storage. */ }
  rememberIdentity(auth.currentUser, payload.token, payload.claims);
  notify(); return auth.currentUser;
};

const restoreSession = async (): Promise<void> => {
  const version = revision;
  let saved: string | null = null;
  try { saved = localStorage.getItem(SESSION_KEY); } catch { /* Storage unavailable. */ }
  if (saved) {
    const cachedIdentity = readIdentity(saved);
    try {
      const session = await request<{ user: PublicUser; claims: Record<string, unknown> }>('/session', undefined, saved);
      if (version !== revision) return;
      bearerToken = saved;
      if (auth.currentUser?.uid === session.user.uid) Object.assign(auth.currentUser, session.user);
      else auth.currentUser = userFrom(session.user);
      rememberIdentity(auth.currentUser, saved, session.claims);
    } catch (error: any) {
      if (version !== revision) return;
      if (networkFailure(error) && cachedIdentity) {
        bearerToken = saved; identityLease = cachedIdentity;
        if (auth.currentUser?.uid !== cachedIdentity.user.uid) auth.currentUser = userFrom(cachedIdentity.user);
      } else {
        const uid = auth.currentUser?.uid || cachedIdentity?.user.uid || null;
        if ([401, 403].includes(error.status)) {
          announceAuthChange(null);
          try { localStorage.removeItem(SESSION_KEY); } catch { /* Storage unavailable. */ }
          await clearPreviousData(uid);
        }
        bearerToken = null; auth.currentUser = null; identityLease = null;
      }
    }
  } else { bearerToken = null; auth.currentUser = null; }
  if (version === revision) notify();
};

export const onAuthStateChanged = (_auth: typeof auth, callback: (user: LocalUser | null) => unknown): (() => void) => {
  listeners.add(callback);
  if (!ready) ready = restoreSession();
  else void ready.then(() => { if (listeners.has(callback)) return callback(auth.currentUser); });
  return () => { listeners.delete(callback); };
};
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key !== SESSION_KEY) return;
  const version = ++revision;
  const uid = announceAuthChange(null);
  bearerToken = null; auth.currentUser = null;
  ready = clearPreviousData(uid).then(async () => { if (revision === version) await restoreSession(); });
});
if (typeof window !== 'undefined') window.addEventListener('online', () => { ready = restoreSession(); });

export const appCheckReady = Promise.resolve(null);
export const getAppCheckToken = async (): Promise<null> => null;
export const getAuthAvailability = (): Promise<AuthAvailability> => request('/config');
export const registerWithEmail = async (email: string, password: string, displayName: string): Promise<LocalUser> => {
  rememberPendingRegistration(email, displayName);
  try { return rememberSession(await request('/register', { email, password, name: displayName })); }
  catch (error) { clearPendingRegistration(email); throw error; }
};
export const signInWithEmail = async (email: string, password: string): Promise<LocalUser> => rememberSession(await request('/login', { email, password }));
export const signInChildWithCustomToken = async (token: string): Promise<LocalUser> => rememberSession(await request('/child-exchange', { token }));
export const signOut = async (): Promise<void> => {
  const token = bearerToken;
  revision += 1;
  const uid = announceAuthChange(null);
  bearerToken = null; auth.currentUser = null;
  try { localStorage.removeItem(SESSION_KEY); } catch { /* Storage unavailable. */ }
  try {
    await clearPreviousData(uid);
    if (token) await request('/logout', {}, token);
  }
  finally {
    if (Capacitor.isNativePlatform()) {
      // Clear the native provider chooser and any session left by older builds.
      // HAEVN's own bearer session has already been removed above.
      await import('@capacitor-firebase/authentication').then(({ FirebaseAuthentication }) => FirebaseAuthentication.signOut()).catch(() => undefined);
    }
    notify();
  }
};
export const sendPasswordReset = async (email: string): Promise<boolean> => { await request('/request-password-reset', { email }); return true; };
export const completePasswordReset = async (token: string, newPassword: string): Promise<void> => { await request('/reset-password', { token, newPassword }); };
export const sendVerificationEmail = async (inviteToken?: string): Promise<void> => {
  if (!auth.currentUser) throw new Error('You must be signed in.');
  await request('/send-verification-email', { ...(inviteToken ? { inviteToken } : {}) }, await auth.currentUser.getIdToken());
};

export const signInWithGoogle = async (): Promise<LocalUser> => {
  if (Capacitor.isNativePlatform()) {
    const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
    // Obtain the provider credential without creating a Firebase Auth session.
    const result = await FirebaseAuthentication.signInWithGoogle({ skipNativeAuth: true });
    const idToken = result.credential?.idToken;
    if (!idToken || idToken.length > 8192) throw new Error('Google did not return a usable sign-in credential. Please try again.');
    return rememberSession(await request('/google/native', { idToken }));
  }
  const popup = window.open('about:blank', 'haevn-google-sign-in', 'popup,width=500,height=680');
  if (!popup) throw new Error('Allow the sign-in popup and try again.');
  return new Promise((resolve, reject) => {
    const expectedOrigin = new URL(apiBase() || window.location.origin).origin;
    let complete = false;
    const cleanup = () => { complete = true; window.removeEventListener('message', receive); window.clearInterval(closed); window.clearTimeout(timeout); popup.close(); };
    const receive = (event: MessageEvent) => {
      if (event.origin !== expectedOrigin || event.source !== popup || event.data?.type !== 'haevn-auth') return;
      cleanup();
      if (event.data.error) { reject(new Error(event.data.error)); return; }
      void rememberSession(event.data).then(resolve, reject);
    };
    window.addEventListener('message', receive);
    const closed = window.setInterval(() => { if (!complete && popup.closed) { cleanup(); reject(new Error('Google sign-in was cancelled.')); } }, 500);
    const timeout = window.setTimeout(() => { cleanup(); reject(new Error('Google sign-in timed out. Please try again.')); }, 120000);
    popup.location.href = `${apiBase()}/api/auth/google/start?origin=${encodeURIComponent(window.location.origin)}`;
  });
};

export const validatePassword = (password: string): { valid: boolean; error?: string } => {
  if (password.length < 8) return { valid: false, error: 'Password must be at least 8 characters long.' };
  if (password.length > 128) return { valid: false, error: 'Password must be at most 128 characters long.' };
  return { valid: true };
};
export const mapFirebaseUserToAppUser = (user: LocalUser, role: 'parent' | 'child' = 'parent'): User => ({
  id: user.uid, name: user.displayName || 'User', avatarUrl: user.photoURL || '/apple-touch-icon.png', role, status: 'active', email: user.email || '',
});
