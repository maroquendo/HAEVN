import { onDocumentCreated, onDocumentDeleted, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { adminDb, adminStorage } from './admin';
import {
  contentDocumentMatchesCurrentFamilyGeneration,
  contentGenerationValuesMatch,
} from './familyContentBarrier';
import { sendFamilyNotification } from './notifications';

type TriggerDocument = Record<string, unknown>;
type NotificationSender = typeof sendFamilyNotification;

const contentEventIsCurrent = async (
  familyId: string,
  content: TriggerDocument
): Promise<boolean> => {
  const family = await adminDb.doc(`families/${familyId}`).get();
  return family.exists && contentDocumentMatchesCurrentFamilyGeneration(family, content);
};

const normalizedMemberIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean))];
};

const comparableRefreshTime = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (typeof value === 'string' || typeof value === 'number') return `${typeof value}:${value}`;
  if (typeof value === 'object') {
    const toMillis = (value as { toMillis?: unknown }).toMillis;
    if (typeof toMillis === 'function') {
      const millis = toMillis.call(value);
      return typeof millis === 'number' && Number.isFinite(millis) ? `millis:${millis}` : undefined;
    }
  }
  return undefined;
};

export const subscriptionRefreshHasNewVideos = (
  before: TriggerDocument,
  after: TriggerDocument
): boolean => {
  const previousRefresh = comparableRefreshTime(before.lastRefreshedAt);
  const currentRefresh = comparableRefreshTime(after.lastRefreshedAt);
  const imported = after.lastVideosImported;
  return currentRefresh !== undefined
    && previousRefresh !== currentRefresh
    && typeof imported === 'number'
    && Number.isFinite(imported)
    && Number.isInteger(imported)
    && imported > 0;
};

export const sendVideoCreatedNotification = async (
  familyId: string,
  videoId: string,
  video: TriggerDocument,
  notify: NotificationSender = sendFamilyNotification
): Promise<void> => {
  if (video.importedFrom === 'subscription') return;
  const recipientIds = normalizedMemberIds(video.recipientIds);
  if (recipientIds.length === 0) return;
  await notify(
    familyId,
    { roles: ['child'], memberIds: recipientIds },
    { title: 'A new video is ready', body: String(video.title || 'New family video') },
    { type: 'video_created', videoId, link: '/' }
  );
};

export const sendSubscriptionRefreshNotification = async (
  familyId: string,
  subscriptionId: string,
  before: TriggerDocument,
  after: TriggerDocument,
  notify: NotificationSender = sendFamilyNotification
): Promise<void> => {
  if (!subscriptionRefreshHasNewVideos(before, after)) return;
  const hasConfiguredRecipients = Array.isArray(after.recipientIds);
  const recipientIds = normalizedMemberIds(after.recipientIds);
  if (hasConfiguredRecipients && recipientIds.length === 0) return;

  const imported = after.lastVideosImported as number;
  const subscriptionName = String(after.name || 'your subscription').trim().slice(0, 100)
    || 'your subscription';
  await notify(
    familyId,
    hasConfiguredRecipients
      ? { roles: ['child'], memberIds: recipientIds }
      : { roles: ['child'] },
    {
      title: imported === 1 ? 'New subscription video' : 'New subscription videos',
      body: `${imported} new ${imported === 1 ? 'video' : 'videos'} from ${subscriptionName}.`,
    },
    {
      type: 'subscription_refreshed',
      subscriptionId,
      videosImported: String(imported),
      link: '/?view=subscriptions',
    }
  );
};

export const notifyWishCreated = onDocumentCreated(
  { document: 'families/{familyId}/wishes/{wishId}', region: 'us-central1' },
  async event => {
    const wish = event.data?.data();
    if (!wish) return;
    const familyId = String(event.params.familyId);
    if (!await contentEventIsCurrent(familyId, wish)) return;
    await sendFamilyNotification(
      familyId,
      { roles: ['parent'] },
      {
        title: 'New video wish',
        body: `${String(wish.authorName || 'A child')} wished for “${String(wish.text || '').slice(0, 100)}”.`,
      },
      { type: 'wish_created', wishId: String(event.params.wishId), link: '/?view=wishlist' }
    );
  }
);

export const notifyVideoCreated = onDocumentCreated(
  { document: 'families/{familyId}/videos/{videoId}', region: 'us-central1' },
  async event => {
    const video = event.data?.data();
    if (!video) return;
    const familyId = String(event.params.familyId);
    if (!await contentEventIsCurrent(familyId, video)) return;
    await sendVideoCreatedNotification(
      familyId,
      String(event.params.videoId),
      video
    );
  }
);

export const notifySubscriptionRefreshed = onDocumentUpdated(
  { document: 'families/{familyId}/subscriptions/{subscriptionId}', region: 'us-central1' },
  async event => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;
    const familyId = String(event.params.familyId);
    if (!await contentEventIsCurrent(familyId, after)) return;
    await sendSubscriptionRefreshNotification(
      familyId,
      String(event.params.subscriptionId),
      before,
      after
    );
  }
);

export const notifyWishFulfilled = onDocumentUpdated(
  { document: 'families/{familyId}/wishes/{wishId}', region: 'us-central1' },
  async event => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === 'fulfilled' || after.status !== 'fulfilled') return;
    const familyId = String(event.params.familyId);
    if (!await contentEventIsCurrent(familyId, after)) return;
    const authorId = String(after.authorId || '');
    if (!authorId) return;
    await sendFamilyNotification(
      familyId,
      { roles: ['child'], memberIds: [authorId] },
      { title: 'Wish granted', body: `Your wish for “${String(after.text || '').slice(0, 100)}” was granted.` },
      { type: 'wish_fulfilled', wishId: String(event.params.wishId), link: '/?view=wishlist' }
    );
  }
);

const mediaReferenceFromVideo = (video: Record<string, unknown>): string | undefined => {
  if (typeof video.mediaReference === 'string') return video.mediaReference;
  if (typeof video.localVideoUrl !== 'string') return undefined;
  try {
    const url = new URL(video.localVideoUrl);
    const marker = '/o/';
    const index = url.pathname.indexOf(marker);
    if (url.hostname !== 'firebasestorage.googleapis.com' || index < 0) return undefined;
    const objectPath = decodeURIComponent(url.pathname.slice(index + marker.length));
    const match = objectPath.match(/^families\/([A-Za-z0-9_-]{1,128})\/media\/([A-Za-z0-9_-]{1,160}\.mp4)$/);
    return match ? `${match[1]}/${match[2]}` : undefined;
  } catch {
    return undefined;
  }
};

export const cleanupDeletedVideo = onDocumentDeleted(
  { document: 'families/{familyId}/videos/{videoId}', region: 'us-central1', retry: true },
  async event => {
    const familyId = String(event.params.familyId);
    const videoId = String(event.params.videoId);
    const deletedVideo = (event.data?.data() || {}) as Record<string, unknown>;
    if (!await contentEventIsCurrent(familyId, deletedVideo)) return;

    // A delayed delete event must not remove notes attached to a subsequently
    // recreated video with the same id.
    await adminDb.runTransaction(async transaction => {
      const videoRef = adminDb.doc(`families/${familyId}/videos/${videoId}`);
      const notesRef = adminDb.doc(`families/${familyId}/videoNotes/${videoId}`);
      const [currentVideo, notes] = await Promise.all([transaction.get(videoRef), transaction.get(notesRef)]);
      if (!currentVideo.exists && notes.exists
        && contentGenerationValuesMatch(notes.get('contentGeneration'), deletedVideo.contentGeneration)) {
        transaction.delete(notesRef);
      }
    });

    const playback = await adminDb.collection(`families/${familyId}/playback`)
      .where('videoId', '==', videoId)
      .limit(400)
      .get();
    if (!playback.empty) {
      const matchingPlayback = playback.docs.filter(item =>
        contentGenerationValuesMatch(item.get('contentGeneration'), deletedVideo.contentGeneration));
      if (matchingPlayback.length > 0) {
        await adminDb.runTransaction(async transaction => {
          const [family, currentVideo, latestPlayback] = await Promise.all([
            transaction.get(adminDb.doc(`families/${familyId}`)),
            transaction.get(adminDb.doc(`families/${familyId}/videos/${videoId}`)),
            transaction.getAll(...matchingPlayback.map(item => item.ref)),
          ]);
          if (!family.exists || currentVideo.exists || !contentDocumentMatchesCurrentFamilyGeneration(family, deletedVideo)) return;
          latestPlayback.filter(item => item.exists && contentGenerationValuesMatch(item.get('contentGeneration'), deletedVideo.contentGeneration))
            .forEach(item => transaction.delete(item.ref));
        });
      }
    }

    const mediaReference = mediaReferenceFromVideo(deletedVideo);
    const match = mediaReference?.match(/^([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,160}\.mp4)$/);
    if (!match || match[1] !== familyId) return;

    // Retain a binary while any remaining saved share still references it.
    const remaining = await adminDb.collection(`families/${familyId}/videos`)
      .where('mediaReference', '==', mediaReference)
      .limit(1)
      .get();
    if (!remaining.empty) return;

    const file = adminStorage.bucket().file(`families/${familyId}/media/${match[2]}`);
    try {
      const [metadata] = await file.getMetadata();
      const marker = metadata.metadata?.contentGeneration;
      const generation = marker === undefined ? 0
        : typeof marker === 'string' && /^\d+$/.test(marker) ? Number(marker) : null;
      if (generation === null || !contentGenerationValuesMatch(generation, deletedVideo.contentGeneration)) return;
      const objectGeneration = Number(metadata.generation);
      if (!Number.isSafeInteger(objectGeneration) || objectGeneration < 1) return;
      // A reset/upload that replaces the object after metadata was read wins.
      await file.delete({ ignoreNotFound: true, ifGenerationMatch: objectGeneration });
    } catch (error) {
      if (![404, 412].includes(Number((error as { code?: unknown }).code))) throw error;
    }
  }
);
