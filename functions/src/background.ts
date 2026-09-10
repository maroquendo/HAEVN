import { opendir } from 'node:fs/promises';
import { Timestamp } from './postgres';
import {
  BackgroundStateStore, compactContentData, reconcileContentSnapshot, WATCHED_COLLECTIONS,
  type BackgroundState, type ContentEvent, type ObservedDocument,
} from './backgroundState';
import { adminDb } from './admin';
import { cleanupExpiredInvitationBatch } from './invitationCleanup';
import { cleanupLocalAuth } from './localAuth';
import { assertSafeDirectory, localMediaStorage } from './mediaStorage';
import { sendFamilyNotification } from './notifications';
import { runScheduledSubscriptionRefresh } from './subscriptionRefreshSchedule';
import {
  contentEventIsCurrent, runDeletedVideoCleanup, sendSubscriptionRefreshNotification, sendVideoCreatedNotification,
} from './triggers';

export const dispatchContentEvent = async (event: ContentEvent): Promise<void> => {
  const parts = event.path.split('/');
  if (parts.length !== 4 || parts[0] !== 'families') return;
  const [, familyId, , documentId] = parts;
  const content = event.type === 'video_deleted' ? event.before : event.after;
  if (!await contentEventIsCurrent(familyId, content)) return;
  switch (event.type) {
    case 'video_deleted': await runDeletedVideoCleanup(familyId, documentId, event.before); break;
    case 'video_created': await sendVideoCreatedNotification(familyId, documentId, event.after); break;
    case 'subscription_refreshed': await sendSubscriptionRefreshNotification(familyId, documentId, event.before, event.after); break;
    case 'wish_created':
      await sendFamilyNotification(familyId, { roles: ['parent'] }, {
        title: 'New video wish', body: `${String(content.authorName || 'A child')} wished for “${String(content.text || '').slice(0, 100)}”.`,
      }, { type: 'wish_created', wishId: documentId, link: '/?view=wishlist' });
      break;
    case 'wish_fulfilled':
      if (typeof content.authorId !== 'string' || !content.authorId) return;
      await sendFamilyNotification(familyId, { roles: ['child'], memberIds: [content.authorId] }, {
        title: 'Wish granted', body: `Your wish for “${String(content.text || '').slice(0, 100)}” was granted.`,
      }, { type: 'wish_fulfilled', wishId: documentId, link: '/?view=wishlist' });
      break;
  }
};

/** Free-plan replacement for paid TTL cleanup; never remove a renewed quota. */
const cleanupExpiredRateLimits = async (): Promise<void> => {
  const now = Timestamp.now();
  for (const collection of ['authRateLimits', 'apiRateLimits', 'mutationReceipts']) {
    await adminDb.runTransaction(async transaction => {
      const expired = await transaction.get(adminDb.collection(collection).where('expiresAt', '<=', now).limit(100));
      expired.docs.forEach(document => transaction.delete(document.ref));
    });
  }
};

/** Deletes at most 50 abandoned immutable uploads, never fresh/unpublished media. */
const cleanupOrphanedMedia = async (cursor?: string): Promise<string | undefined> => {
  const local = localMediaStorage();
  if (!local) return undefined;
  await assertSafeDirectory(local.root);
  // A bounded directory pass prevents the maintenance worker monopolizing RAM.
  const families: string[] = [];
  for await (const entry of await opendir(local.root)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('Unsafe family media directory.');
    if (families.length >= 200) throw new Error('Media family scan limit exceeded.');
    families.push(entry.name);
  }
  families.sort();
  const familyId = families.find(id => !cursor || id > cursor) || families[0];
  if (!familyId) return undefined;
  const files = await local.list(familyId, 2001);
  if (files.length > 2000) throw new Error('Media orphan scan limit exceeded.');
  let removed = 0;
  for (const file of files) {
    try {
      const metadata = await file.metadata();
      if (Date.now() - metadata.modifiedAt < 24 * 60 * 60 * 1000) continue;
      const filename = file.name.split('/').at(-1)!;
      const references = await adminDb.collection(`families/${familyId}/videos`).where('mediaReference', '==', `${familyId}/${filename}`).limit(1).get();
      if (!references.empty) continue;
      await file.delete(metadata.generation);
      if (++removed >= 50) return cursor;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return familyId;
};

export interface BackgroundWorker { assertHealthy(): void; stop(): Promise<void> }

export const startBackgroundWorker = async (directory: string, documentLimit = 2000): Promise<BackgroundWorker> => {
  const store = new BackgroundStateStore(directory);
  let state = await store.load();
  let stopping = false;
  let failure: unknown;
  let chain = Promise.resolve();
  let queued = 0;
  const initialized = new Set<string>();
  const report = (error: unknown) => { failure = error; console.error('Background worker failed.', error); };
  const serialize = (work: () => Promise<void>) => {
    if (stopping || failure) return;
    if (queued >= 100) { report(new Error('Background snapshot queue exceeded its bounded capacity.')); return; }
    queued += 1;
    chain = chain.then(work).catch(report).finally(() => { queued -= 1; });
  };
  const persist = async (next: BackgroundState) => { await store.save(next); state = next; };
  const unsubscribe = WATCHED_COLLECTIONS.map(collection => adminDb.collectionGroup(collection).limit(documentLimit + 1).onSnapshot(snapshot => {
    if (snapshot.size > documentLimit) { report(new Error(`Background ${collection} document limit ${documentLimit} exceeded; refusing a partial baseline.`)); return; }
    const records: Record<string, ObservedDocument> = Object.create(null) as Record<string, ObservedDocument>;
    for (const doc of snapshot.docs) {
      const parts = doc.ref.path.split('/');
      if (parts.length !== 4 || parts[0] !== 'families') continue;
      records[doc.ref.path] = { version: `${doc.updateTime.seconds}:${doc.updateTime.nanoseconds}`, data: compactContentData(doc.data()) };
    }
    serialize(async () => {
      await persist(reconcileContentSnapshot(state, collection, records));
      initialized.add(collection);
    });
  }, report));

  const tick = setInterval(() => {
    if (queued > 0 || initialized.size !== WATCHED_COLLECTIONS.length) return;
    serialize(async () => {
      for (const event of state.pending.filter(item => !item.retryAt || item.retryAt <= Date.now()).slice(0, 25)) {
        try {
          await dispatchContentEvent(event);
          await persist({ ...state, pending: state.pending.filter(item => item.id !== event.id) });
        } catch (error) {
          // Preserve failed deliveries durably; other families still progress.
          const attempts = (event.attempts || 0) + 1;
          const retryAt = Date.now() + Math.min(60 * 60_000, 30_000 * 2 ** Math.min(attempts, 7));
          await persist({ ...state, pending: state.pending.map(item => item.id === event.id ? { ...item, attempts, retryAt } : item) });
          console.error('Background event deferred for retry.', { eventId: event.id, attempts, error });
        }
      }
      if (Date.now() - (state.lastMaintenanceAt || 0) >= 60 * 60_000) {
        // Persist the attempt so restarts do not repeatedly run maintenance.
        await persist({ ...state, lastMaintenanceAt: Date.now() });
        for (const work of [cleanupExpiredInvitationBatch, runScheduledSubscriptionRefresh, cleanupExpiredRateLimits, cleanupLocalAuth]) {
          try { await work(); } catch (error) { console.error('Hourly background task failed; will retry next hour.', error); }
        }
        try { await persist({ ...state, orphanCursor: await cleanupOrphanedMedia(state.orphanCursor) }); }
        catch (error) { console.error('Orphaned media cleanup failed; will retry next hour.', error); }
      }
    });
  }, 1000);
  tick.unref();
  return {
    assertHealthy: () => {
      if (failure) throw failure;
      if (stopping || initialized.size !== WATCHED_COLLECTIONS.length) throw new Error('Background listeners are not ready.');
    },
    stop: async () => { stopping = true; clearInterval(tick); unsubscribe.forEach(stop => stop()); await chain; },
  };
};
