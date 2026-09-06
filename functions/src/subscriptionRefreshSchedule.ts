import { FieldPath } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { adminDb } from './admin';
import { normalizeContentGeneration } from './familyContentBarrier';
import { refreshFamilySubscription } from './routes/subscriptions';

const REFRESH_BATCH_LIMIT = 10;
export const AUTOMATIC_REFRESH_MIN_AGE_MS = 6 * 60 * 60 * 1000;
const STATE_PATH = 'systemState/subscriptionRefresh';

interface RefreshCandidate {
  path: string;
  familyId: string;
  subscriptionId: string;
  data: Record<string, unknown>;
}

const timestampMillis = (value: unknown): number | null => {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    const millis = (value as { toMillis: () => unknown }).toMillis();
    return typeof millis === 'number' && Number.isFinite(millis) ? millis : null;
  }
  return null;
};

export const automaticSubscriptionRefreshIsDue = (
  data: Record<string, unknown>,
  now = Date.now(),
  minAgeMs = AUTOMATIC_REFRESH_MIN_AGE_MS
): boolean => {
  const lastRefresh = timestampMillis(data.lastRefreshedAt);
  return lastRefresh === null || now - lastRefresh >= minAgeMs;
};

export const runAutomaticRefreshCandidates = async (
  candidates: RefreshCandidate[],
  refresh: (familyId: string, subscriptionId: string, contentGeneration: number) => Promise<unknown> =
    (familyId, subscriptionId, contentGeneration) =>
      refreshFamilySubscription(familyId, subscriptionId, undefined, contentGeneration),
  now = Date.now(),
  reportError: (path: string, error: unknown) => void = (path, error) => console.error('Automatic subscription refresh failed.', { path, error })
): Promise<{ attempted: number; succeeded: number; failed: number }> => {
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  for (const candidate of candidates.slice(0, REFRESH_BATCH_LIMIT)) {
    if (!automaticSubscriptionRefreshIsDue(candidate.data, now)) continue;
    attempted += 1;
    try {
      await refresh(
        candidate.familyId,
        candidate.subscriptionId,
        normalizeContentGeneration(candidate.data.contentGeneration)
      );
      succeeded += 1;
    } catch (error) {
      failed += 1;
      reportError(candidate.path, error);
    }
  }
  return { attempted, succeeded, failed };
};

const loadNextCandidates = async (): Promise<{ candidates: RefreshCandidate[]; nextCursor: string | null }> => {
  const stateRef = adminDb.doc(STATE_PATH);
  const state = await stateRef.get();
  const cursor = typeof state.get('cursorPath') === 'string' ? String(state.get('cursorPath')) : '';
  const base = adminDb.collectionGroup('subscriptions').orderBy(FieldPath.documentId()).limit(REFRESH_BATCH_LIMIT);
  let snapshot = cursor ? await base.startAfter(adminDb.doc(cursor)).get() : await base.get();
  if (snapshot.empty && cursor) snapshot = await base.get();

  const candidates = snapshot.docs.flatMap(document => {
    const parts = document.ref.path.split('/');
    if (parts.length !== 4 || parts[0] !== 'families' || parts[2] !== 'subscriptions') return [];
    return [{
      path: document.ref.path,
      familyId: parts[1],
      subscriptionId: parts[3],
      data: document.data(),
    }];
  });
  const lastDocument = snapshot.docs.at(-1);
  const nextCursor = snapshot.size < REFRESH_BATCH_LIMIT ? null : lastDocument?.ref.path || null;
  return { candidates, nextCursor };
};

export const runScheduledSubscriptionRefresh = async (): Promise<void> => {
  const { candidates, nextCursor } = await loadNextCandidates();
  const outcome = await runAutomaticRefreshCandidates(candidates);
  await adminDb.doc(STATE_PATH).set({
    cursorPath: nextCursor,
    lastRunAt: new Date().toISOString(),
    ...outcome,
  }, { merge: true });
};

export const refreshDueSubscriptions = onSchedule({
  schedule: 'every 60 minutes',
  region: 'us-central1',
  timeZone: 'Etc/UTC',
  timeoutSeconds: 540,
  memory: '512MiB',
  maxInstances: 1,
  retryCount: 1,
}, async () => {
  await runScheduledSubscriptionRefresh();
});
