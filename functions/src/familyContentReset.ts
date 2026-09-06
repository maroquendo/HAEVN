import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { deleteFamilyMediaBeforeGeneration } from './mediaStorage';
import { familyContentGeneration } from './familyContentBarrier';
import { HttpError } from './http';

export const RESETTABLE_FAMILY_COLLECTIONS = [
  'videos',
  'videoNotes',
  'wishes',
  'subscriptions',
  'playback',
  'usage',
] as const;

const RESET_BATCH_SIZE = 350;
const MAX_BATCHES_PER_COLLECTION_PER_REQUEST = 100;
export const RESET_WORKER_LEASE_MS = 3 * 60 * 1000;

export const isResetConfirmation = (value: string): boolean => value.trim() === 'RESET';

export interface ResetStartState {
  contentGeneration: number;
  resetInProgress: boolean;
  activeRequestId?: string;
  completedRequestId?: string;
  hasCompletedAt: boolean;
  workerLeaseActive?: boolean;
}

export type ResetStartDecision =
  | { kind: 'start'; contentGeneration: number }
  | { kind: 'resume'; contentGeneration: number }
  | { kind: 'complete'; contentGeneration: number }
  | { kind: 'conflict'; contentGeneration: number };

/** Pure transition used by the Firestore transaction and focused tests. */
export const decideResetStart = (state: ResetStartState, requestId: string): ResetStartDecision => {
  if (state.resetInProgress) {
    if ((!state.activeRequestId || state.activeRequestId === requestId) && !state.workerLeaseActive) {
      return { kind: 'resume', contentGeneration: Math.max(1, state.contentGeneration) };
    }
    return { kind: 'conflict', contentGeneration: state.contentGeneration };
  }
  if (state.hasCompletedAt && state.completedRequestId === requestId) {
    return { kind: 'complete', contentGeneration: state.contentGeneration };
  }
  return { kind: 'start', contentGeneration: state.contentGeneration + 1 };
};

interface ResetLease {
  requestId: string;
  workerId: string;
  contentGeneration: number;
  alreadyComplete: boolean;
}

const timestampMillis = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    const millis = (value as { toMillis: () => unknown }).toMillis();
    return typeof millis === 'number' && Number.isFinite(millis) ? millis : 0;
  }
  return 0;
};

const beginFamilyContentReset = async (
  familyId: string,
  requestId: string,
  workerId = randomUUID(),
  now = Date.now()
): Promise<ResetLease> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  return adminDb.runTransaction(async transaction => {
    const family = await transaction.get(familyRef);
    if (!family.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    if (family.get('deletionPending') === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }

    const leaseUntil = timestampMillis(family.get('contentResetLeaseUntil'));
    const decision = decideResetStart({
      contentGeneration: familyContentGeneration(family),
      resetInProgress: family.get('contentResetInProgress') === true,
      activeRequestId: typeof family.get('contentResetOperationId') === 'string'
        ? String(family.get('contentResetOperationId'))
        : undefined,
      completedRequestId: typeof family.get('contentResetRequestId') === 'string'
        ? String(family.get('contentResetRequestId'))
        : undefined,
      hasCompletedAt: family.get('contentResetAt') !== undefined && family.get('contentResetAt') !== null,
      workerLeaseActive: leaseUntil > now,
    }, requestId);

    if (decision.kind === 'conflict') {
      throw new HttpError(
        409,
        'Another family content reset is already in progress.',
        'content_reset_in_progress',
        {
          contentGeneration: decision.contentGeneration,
          retryAfterSeconds: Math.max(1, Math.ceil((leaseUntil - now) / 1000)),
        }
      );
    }
    if (decision.kind === 'complete') {
      return {
        requestId,
        workerId,
        contentGeneration: decision.contentGeneration,
        alreadyComplete: true,
      };
    }

    if (decision.kind === 'start') {
      transaction.update(familyRef, {
        contentGeneration: decision.contentGeneration,
        contentResetInProgress: true,
        contentResetOperationId: requestId,
        contentResetWorkerId: workerId,
        contentResetLeaseUntil: Timestamp.fromMillis(now + RESET_WORKER_LEASE_MS),
        contentResetStartedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      // Repair an incomplete marker from an interrupted rollout without
      // advancing the generation a second time.
      transaction.update(familyRef, {
        contentGeneration: decision.contentGeneration,
        contentResetOperationId: requestId,
        contentResetWorkerId: workerId,
        contentResetLeaseUntil: Timestamp.fromMillis(now + RESET_WORKER_LEASE_MS),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    return {
      requestId,
      workerId,
      contentGeneration: decision.contentGeneration,
      alreadyComplete: false,
    };
  });
};

const resetLeaseIsCurrent = (family: { get(field: string): unknown }, lease: ResetLease): boolean =>
  family.get('contentResetInProgress') === true
  && familyContentGeneration(family) === lease.contentGeneration
  && family.get('contentResetOperationId') === lease.requestId
  && family.get('contentResetWorkerId') === lease.workerId;

const assertResetLease = (family: { get(field: string): unknown }, lease: ResetLease): void => {
  if (resetLeaseIsCurrent(family, lease)) return;
  throw new HttpError(
    409,
    'This reset worker no longer owns the active reset.',
    'content_reset_superseded',
    { expectedContentGeneration: lease.contentGeneration, contentGeneration: familyContentGeneration(family) }
  );
};

const releaseResetWorkerLease = async (familyId: string, lease: ResetLease): Promise<void> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  await adminDb.runTransaction(async transaction => {
    const family = await transaction.get(familyRef);
    if (!family.exists || !resetLeaseIsCurrent(family, lease)) return;
    transaction.update(familyRef, {
      contentResetWorkerId: FieldValue.delete(),
      contentResetLeaseUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
};

const deleteCollectionInBatches = async (
  familyId: string,
  collectionName: string,
  lease: ResetLease
): Promise<void> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const collection = adminDb.collection(`families/${familyId}/${collectionName}`);
  for (let pass = 0; pass < MAX_BATCHES_PER_COLLECTION_PER_REQUEST; pass += 1) {
    const deleted = await adminDb.runTransaction(async transaction => {
      const family = await transaction.get(familyRef);
      assertResetLease(family, lease);
      const snapshot = await transaction.get(collection.limit(RESET_BATCH_SIZE));
      snapshot.docs.forEach(document => transaction.delete(document.ref));
      transaction.update(familyRef, {
        contentResetLeaseUntil: Timestamp.fromMillis(Date.now() + RESET_WORKER_LEASE_MS),
      });
      return snapshot.size;
    });
    if (deleted < RESET_BATCH_SIZE) return;
  }
  throw new HttpError(
    409,
    `The ${collectionName} reset is still in progress. Run the reset again to finish it.`,
    'content_reset_incomplete',
    { collection: collectionName }
  );
};

/**
 * Server-side and retry-safe: every operation is idempotent, so a caller can
 * repeat the request after a timeout without recreating or skipping content.
 */
export const resetFamilyContent = async (
  familyId: string,
  requestId: string
): Promise<{ contentGeneration: number }> => {
  const lease = await beginFamilyContentReset(familyId, requestId);
  if (lease.alreadyComplete) return { contentGeneration: lease.contentGeneration };

  try {
    for (const collectionName of RESETTABLE_FAMILY_COLLECTIONS) {
      await deleteCollectionInBatches(familyId, collectionName, lease);
    }

    const familyRef = adminDb.doc(`families/${familyId}`);
    await adminDb.runTransaction(async transaction => {
      const family = await transaction.get(familyRef);
      assertResetLease(family, lease);
      transaction.update(familyRef, {
        contentResetLeaseUntil: Timestamp.fromMillis(Date.now() + RESET_WORKER_LEASE_MS),
      });
    });

    await deleteFamilyMediaBeforeGeneration(familyId, lease.contentGeneration);

    const controlsRef = adminDb.doc(`families/${familyId}/settings/controls`);
    const legacyDataRef = adminDb.doc(`families/${familyId}/data/appData`);
    await adminDb.runTransaction(async transaction => {
      const family = await transaction.get(familyRef);
      assertResetLease(family, lease);
      transaction.set(controlsRef, {
        contentGeneration: lease.contentGeneration,
        dailyTimeLimit: 60,
        schedule: { start: '09:00', end: '18:00' },
        isEnabled: false,
        strictPrivacy: true,
        childOverrides: {},
        weekendExtraMinutes: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(legacyDataRef, {
        contentGeneration: lease.contentGeneration,
        videos: [],
        wishes: [],
        subscriptions: [],
        playback: [],
        usage: [],
        parentalControls: {
          dailyTimeLimit: 60,
          schedule: { start: '09:00', end: '18:00' },
          isEnabled: false,
          strictPrivacy: true,
          childOverrides: {},
          weekendExtraMinutes: 0,
        },
        dailyWatchTime: 0,
        dailyWatchTimeByChild: {},
        lastResetDate: new Date().toISOString().slice(0, 10),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    await adminDb.runTransaction(async transaction => {
      const family = await transaction.get(familyRef);
      if (!family.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');

      const currentGeneration = familyContentGeneration(family);
      const activeRequestId = String(family.get('contentResetOperationId') || '');
      const alreadyFinalized = family.get('contentResetInProgress') !== true
        && currentGeneration === lease.contentGeneration
        && family.get('contentResetRequestId') === lease.requestId;
      if (alreadyFinalized) return;
      if (
        family.get('contentResetInProgress') !== true
        || currentGeneration !== lease.contentGeneration
        || activeRequestId !== lease.requestId
        || family.get('contentResetWorkerId') !== lease.workerId
      ) {
        throw new HttpError(
          409,
          'This reset was superseded before it could be finalized.',
          'content_reset_superseded',
          { expectedContentGeneration: lease.contentGeneration, contentGeneration: currentGeneration }
        );
      }

      transaction.update(familyRef, {
        contentResetInProgress: false,
        contentResetOperationId: FieldValue.delete(),
        contentResetWorkerId: FieldValue.delete(),
        contentResetLeaseUntil: FieldValue.delete(),
        contentResetStartedAt: FieldValue.delete(),
        contentResetRequestId: lease.requestId,
        contentResetAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return { contentGeneration: lease.contentGeneration };
  } catch (error) {
    // A handled failure is safe to retry immediately with the same request ID.
    // If the process is killed outright this block cannot run; the short lease
    // still prevents an overlapping replacement until it expires.
    await releaseResetWorkerLease(familyId, lease).catch(releaseError => {
      console.error('Failed to release family content reset worker lease.', {
        familyId,
        contentGeneration: lease.contentGeneration,
        releaseError,
      });
    });
    throw error;
  }
};
