import { FieldValue, type DocumentReference, type Query, type QueryDocumentSnapshot, type UpdateData } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { HttpError } from './http';

const MAX_REFERENCES_PER_QUERY = 2_000;
const WRITE_BATCH_SIZE = 400;

type Data = Record<string, unknown>;
type Mutation = { ref: DocumentReference; delete?: true; data?: UpdateData<Data> };

const memberId = (value: unknown): string => {
  if (!value || typeof value !== 'object') return '';
  return String((value as Data).id || '');
};

const withoutChild = (values: unknown, childId: string): unknown[] =>
  (Array.isArray(values) ? values : []).filter(value => memberId(value) !== childId);

const stringListHas = (value: unknown, childId: string): boolean =>
  Array.isArray(value) && value.map(String).includes(childId);

export const videoReferencesChild = (video: Data, childId: string): boolean =>
  String(video.senderId || memberId(video.sender)) === childId
  || stringListHas(video.recipientIds, childId)
  || (Array.isArray(video.recipients) && video.recipients.some(value => memberId(value) === childId))
  || Boolean(video.childPlayback && typeof video.childPlayback === 'object' && childId in (video.childPlayback as Data))
  || (Array.isArray(video.comments) && video.comments.some(comment =>
    memberId(comment && typeof comment === 'object' ? (comment as Data).author : undefined) === childId));

export const subscriptionReferencesChild = (subscription: Data, childId: string): boolean =>
  stringListHas(subscription.recipientIds, childId)
  || (Array.isArray(subscription.recipients) && subscription.recipients.some(value => memberId(value) === childId));

export const sanitizeVideoForDeletedChild = (
  video: Data,
  childId: string,
  previousReaction?: 'love' | 'dislike'
): Data | null => {
  if (String(video.senderId || memberId(video.sender)) === childId) return null;
  const childPlayback = { ...((video.childPlayback || {}) as Data) };
  delete childPlayback[childId];
  const reactions = { love: 0, dislike: 0, ...((video.reactions || {}) as Data) } as Record<'love' | 'dislike', number>;
  if (previousReaction) reactions[previousReaction] = Math.max(0, Number(reactions[previousReaction] || 0) - 1);
  return {
    recipientIds: (Array.isArray(video.recipientIds) ? video.recipientIds : []).map(String).filter(id => id !== childId),
    recipients: withoutChild(video.recipients, childId),
    comments: (Array.isArray(video.comments) ? video.comments : []).filter(comment => {
      const author = comment && typeof comment === 'object' ? (comment as Data).author : undefined;
      return memberId(author) !== childId;
    }),
    childPlayback,
    reactions,
  };
};

export const sanitizeSubscriptionForDeletedChild = (subscription: Data, childId: string): Data => ({
  recipientIds: (Array.isArray(subscription.recipientIds) ? subscription.recipientIds : [])
    .map(String)
    .filter(id => id !== childId),
  recipients: withoutChild(subscription.recipients, childId),
});

export const removeChildFromSharingRules = (value: unknown, childId: string): Record<string, string[]> => {
  const rules = { ...((value || {}) as Record<string, unknown>) };
  delete rules[childId];
  return Object.fromEntries(Object.entries(rules).map(([senderId, recipients]) => [
    senderId,
    (Array.isArray(recipients) ? recipients : []).map(String).filter(id => id !== childId),
  ]));
};

const boundedQuery = async (query: Query): Promise<QueryDocumentSnapshot[]> => {
  const snapshot = await query.limit(MAX_REFERENCES_PER_QUERY + 1).get();
  if (snapshot.size > MAX_REFERENCES_PER_QUERY) {
    throw new HttpError(409, 'This child has too much linked data to remove in one request. Retry after support cleanup.', 'child_cleanup_too_large');
  }
  return snapshot.docs;
};

const commitMutations = async (mutations: Mutation[]): Promise<void> => {
  for (let offset = 0; offset < mutations.length; offset += WRITE_BATCH_SIZE) {
    const batch = adminDb.batch();
    mutations.slice(offset, offset + WRITE_BATCH_SIZE).forEach(mutation => {
      if (mutation.delete) batch.delete(mutation.ref);
      else batch.update(mutation.ref, mutation.data!);
    });
    await batch.commit();
  }
};

export const cleanupChildReferences = async (familyId: string, childId: string, authUid: string): Promise<void> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const [playback, usage, wishes, videos, subscriptions, tokens, ownersByMember, ownersByAuth, credentials, notes] = await Promise.all([
    boundedQuery(familyRef.collection('playback').where('childId', '==', childId)),
    boundedQuery(familyRef.collection('usage').where('childId', '==', childId)),
    boundedQuery(familyRef.collection('wishes')),
    boundedQuery(familyRef.collection('videos')),
    boundedQuery(familyRef.collection('subscriptions')),
    boundedQuery(familyRef.collection('notificationTokens').where('memberId', '==', childId)),
    boundedQuery(adminDb.collection('notificationTokenOwners').where('memberId', '==', childId)),
    boundedQuery(adminDb.collection('notificationTokenOwners').where('authUid', '==', authUid)),
    boundedQuery(adminDb.collection('childCredentials').where('childId', '==', childId)),
    boundedQuery(familyRef.collection('videoNotes')),
  ]);

  const mutations = new Map<string, Mutation>();
  const reactionByVideo = new Map<string, 'love' | 'dislike'>();
  playback.forEach(doc => {
    const reaction = doc.get('userReaction');
    const videoId = String(doc.get('videoId') || '');
    if (videoId && (reaction === 'love' || reaction === 'dislike')) reactionByVideo.set(videoId, reaction);
  });
  [...playback, ...usage].forEach(doc => {
    mutations.set(doc.ref.path, { ref: doc.ref, delete: true });
  });
  wishes.filter(doc => String(doc.get('authorId') || memberId(doc.get('author'))) === childId).forEach(doc => {
    mutations.set(doc.ref.path, { ref: doc.ref, delete: true });
  });
  videos.filter(doc => videoReferencesChild(doc.data(), childId) || reactionByVideo.has(doc.id)).forEach(doc => {
    const sanitized = sanitizeVideoForDeletedChild(doc.data(), childId, reactionByVideo.get(doc.id));
    mutations.set(doc.ref.path, sanitized
      ? { ref: doc.ref, data: { ...sanitized, updatedAt: FieldValue.serverTimestamp() } }
      : { ref: doc.ref, delete: true });
  });
  notes.filter(doc => videoReferencesChild(doc.data(), childId)).forEach(doc => {
    const sanitized = sanitizeVideoForDeletedChild(doc.data(), childId);
    mutations.set(doc.ref.path, {
      ref: doc.ref,
      data: { comments: sanitized?.comments || [], updatedAt: FieldValue.serverTimestamp() },
    });
  });
  subscriptions.filter(doc => subscriptionReferencesChild(doc.data(), childId)).forEach(doc => mutations.set(doc.ref.path, {
    ref: doc.ref,
    data: { ...sanitizeSubscriptionForDeletedChild(doc.data(), childId), updatedAt: FieldValue.serverTimestamp() },
  }));
  tokens.forEach(doc => {
    mutations.set(doc.ref.path, { ref: doc.ref, delete: true });
  });
  [...ownersByMember, ...ownersByAuth].filter(doc =>
    String(doc.get('familyId') || '') === familyId
    && (String(doc.get('memberId') || '') === childId || String(doc.get('authUid') || '') === authUid)
  ).forEach(doc => {
    mutations.set(doc.ref.path, { ref: doc.ref, delete: true });
  });
  credentials.filter(doc => String(doc.get('familyId') || '') === familyId).forEach(doc => {
    mutations.set(doc.ref.path, { ref: doc.ref, delete: true });
  });

  const [controlsSnap, legacySnap] = await Promise.all([
    familyRef.collection('settings').doc('controls').get(),
    familyRef.collection('data').doc('appData').get(),
  ]);
  if (controlsSnap.exists) {
    const overrides = { ...((controlsSnap.get('childOverrides') || {}) as Data) };
    delete overrides[childId];
    mutations.set(controlsSnap.ref.path, {
      ref: controlsSnap.ref,
      data: { childOverrides: overrides, updatedAt: FieldValue.serverTimestamp() },
    });
  }
  if (legacySnap.exists) {
    const legacy = legacySnap.data() || {};
    const controls = { ...((legacy.parentalControls || {}) as Data) };
    const overrides = { ...((controls.childOverrides || {}) as Data) };
    delete overrides[childId];
    controls.childOverrides = overrides;
    mutations.set(legacySnap.ref.path, {
      ref: legacySnap.ref,
      data: {
        videos: (Array.isArray(legacy.videos) ? legacy.videos : []).flatMap(video => {
          const sanitized = sanitizeVideoForDeletedChild(video as Data, childId);
          return sanitized ? [{ ...(video as Data), ...sanitized }] : [];
        }),
        wishes: (Array.isArray(legacy.wishes) ? legacy.wishes : []).filter(wish =>
          String((wish as Data).authorId || memberId((wish as Data).author)) !== childId),
        subscriptions: (Array.isArray(legacy.subscriptions) ? legacy.subscriptions : []).map(subscription => ({
          ...(subscription as Data),
          ...sanitizeSubscriptionForDeletedChild(subscription as Data, childId),
        })),
        playback: (Array.isArray(legacy.playback) ? legacy.playback : []).filter(item => String((item as Data).childId) !== childId),
        usage: (Array.isArray(legacy.usage) ? legacy.usage : []).filter(item => String((item as Data).childId) !== childId),
        parentalControls: controls,
        updatedAt: FieldValue.serverTimestamp(),
      },
    });
  }

  await commitMutations([...mutations.values()]);
};
