import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { config } from './config';
import { HttpError } from './http';

export const normalizeName = (name: string): string =>
  name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');

export const normalizeEmail = (email: string): string => email.trim().toLocaleLowerCase('en-US');

export const sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

export const secureToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export const credentialLookup = (name: string, pin: string): string =>
  createHmac('sha256', config.childLoginPepper())
    .update(`${normalizeName(name)}\0${pin}`, 'utf8')
    .digest('hex');

export const parentPinDigest = (familyId: string, parentId: string, pin: string): string =>
  createHmac('sha256', config.childLoginPepper())
    .update(`parent\0${familyId}\0${parentId}\0${pin}`, 'utf8')
    .digest('hex');

export const safeDigestEqual = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
};

export const generatePin = (): string => String(randomInt(100000, 1_000_000));

const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;

export interface LoginRateScope {
  key: string;
  limit: number;
}

export const requestNetworkAddress = (request: Pick<Request, 'ip' | 'socket'>): string =>
  request.ip || request.socket.remoteAddress || 'unknown';

export const childLoginRateScopes = (
  networkAddress: string,
  firstName: string,
  lookup: string
): LoginRateScope[] => {
  const keyed = (kind: string, value: string): string => sha256(`child-login\0${kind}\0${value}`);
  return [
    // Broad network history is intentionally independent of User-Agent and is
    // never cleared by a successful login.
    { key: keyed('network', networkAddress), limit: 20 },
    { key: keyed('network-name', `${networkAddress}\0${normalizeName(firstName)}`), limit: 10 },
    { key: keyed('name', normalizeName(firstName)), limit: 50 },
    { key: keyed('credential', lookup), limit: 5 },
  ];
};

const loginRateLimitRef = (scope: LoginRateScope) => adminDb.doc(`authRateLimits/${scope.key}`);

export const assertLoginAllowed = async (scopes: LoginRateScope[]): Promise<void> => {
  const refs = scopes.map(loginRateLimitRef);
  await adminDb.runTransaction(async transaction => {
    const snapshots = await transaction.getAll(...refs);
    const currentTime = Date.now();
    for (let index = 0; index < snapshots.length; index += 1) {
      const snap = snapshots[index];
      const windowStartedAt = snap.get('windowStartedAt') as Timestamp | undefined;
      const attempts = Number(snap.get('attempts') || 0);
      if (windowStartedAt && currentTime - windowStartedAt.toMillis() < ATTEMPT_WINDOW_MS && attempts >= scopes[index].limit) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((ATTEMPT_WINDOW_MS - (currentTime - windowStartedAt.toMillis())) / 1000)
        );
        throw new HttpError(429, 'Too many attempts. Please wait before trying again.', 'rate_limited', {
          retryAfterSeconds,
        });
      }
    }
    // Reserve before checking credentials so simultaneous guesses cannot all
    // pass a read-only limit check. A failed reservation consumes no scopes.
    const now = Timestamp.now();
    snapshots.forEach((snap, index) => {
      const startedAt = snap.get('windowStartedAt') as Timestamp | undefined;
      const expired = !startedAt || Date.now() - startedAt.toMillis() >= ATTEMPT_WINDOW_MS;
      transaction.set(refs[index], {
        attempts: expired ? 1 : FieldValue.increment(1),
        windowStartedAt: expired ? now : startedAt,
        expiresAt: Timestamp.fromMillis(Date.now() + ATTEMPT_WINDOW_MS * 2),
      }, { merge: true });
    });
  });
};

export const clearCredentialLoginFailures = async (scopes: LoginRateScope[]): Promise<void> => {
  const credential = scopes.at(-1);
  if (credential) await loginRateLimitRef(credential).delete().catch(() => undefined);
};

const scopedRateLimitRef = (scope: string) =>
  adminDb.doc(`authRateLimits/${sha256(`scope\0${scope}`)}`);

export const assertScopedAttemptAllowed = async (scope: string): Promise<void> => {
  const snap = await scopedRateLimitRef(scope).get();
  if (!snap.exists) return;
  const startedAt = snap.get('windowStartedAt') as Timestamp | undefined;
  const attempts = Number(snap.get('attempts') || 0);
  if (startedAt && Date.now() - startedAt.toMillis() < ATTEMPT_WINDOW_MS && attempts >= MAX_ATTEMPTS) {
    throw new HttpError(429, 'Too many attempts. Please wait before trying again.', 'rate_limited');
  }
};

export const recordScopedFailure = async (scope: string): Promise<void> => {
  const ref = scopedRateLimitRef(scope);
  await adminDb.runTransaction(async transaction => {
    const snap = await transaction.get(ref);
    const current = Timestamp.now();
    const startedAt = snap.get('windowStartedAt') as Timestamp | undefined;
    const expired = !startedAt || Date.now() - startedAt.toMillis() >= ATTEMPT_WINDOW_MS;
    transaction.set(ref, {
      attempts: expired ? 1 : FieldValue.increment(1),
      windowStartedAt: expired ? current : startedAt,
      expiresAt: Timestamp.fromMillis(Date.now() + ATTEMPT_WINDOW_MS * 2),
    }, { merge: true });
  });
};

export const clearScopedFailures = async (scope: string): Promise<void> => {
  await scopedRateLimitRef(scope).delete().catch(() => undefined);
};

export interface FixedWindowQuota {
  scope: string;
  limit: number;
  windowMs: number;
}

/** Atomically consumes all supplied quotas or consumes none of them. */
export const consumeFixedWindowQuotas = async (quotas: FixedWindowQuota[]): Promise<void> => {
  const refs = quotas.map(quota => adminDb.doc(`apiRateLimits/${sha256(quota.scope)}`));
  await adminDb.runTransaction(async transaction => {
    const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)));
    const currentTime = Date.now();
    const states = snapshots.map((snapshot, index) => {
      const quota = quotas[index];
      const startedAt = snapshot.get('windowStartedAt') as Timestamp | undefined;
      const expired = !startedAt || currentTime - startedAt.toMillis() >= quota.windowMs;
      return {
        quota,
        expired,
        startedAt,
        count: expired ? 0 : Number(snapshot.get('count') || 0),
      };
    });
    const blocked = states.find(state => state.count >= state.quota.limit);
    if (blocked) {
      const elapsed = blocked.startedAt ? currentTime - blocked.startedAt.toMillis() : 0;
      throw new HttpError(429, 'This feature has reached its temporary usage limit. Please try again later.', 'rate_limited', {
        retryAfterSeconds: Math.max(1, Math.ceil((blocked.quota.windowMs - elapsed) / 1000)),
      });
    }
    states.forEach((state, index) => {
      const windowStartedAt = state.expired ? Timestamp.now() : state.startedAt;
      transaction.set(refs[index], {
        count: state.count + 1,
        windowStartedAt,
        expiresAt: Timestamp.fromMillis(currentTime + state.quota.windowMs * 2),
      }, { merge: true });
    });
  });
};
