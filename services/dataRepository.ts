import {
  collection,
  arrayUnion,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  AppData,
  ChildPlaybackState,
  DailyWatchState,
  Family,
  ParentalControls,
  Subscription,
  User,
  Video,
  Wish,
} from '../types';
import getInitialData from '../utils/data';
import { db } from './firebase';

type RepositoryErrorHandler = (error: Error) => void;

const stripUndefined = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map(item => stripUndefined(item)) as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, stripUndefined(item)])
    ) as T;
  }
  return value;
};

const publicMember = (member: User): User => {
  // The extra field is accepted only so an unmigrated legacy record can be
  // scrubbed before it reaches React state. It is intentionally not in User.
  const safe = { ...member } as User & { parentPin?: string };
  delete safe.joinPin;
  delete safe.parentPin;
  return safe;
};

const publicFamily = (family: Family): Family => {
  const safe = { ...family } as Family & Record<string, unknown>;
  for (const key of ['pin', 'parentPin', 'parentPins', 'childPins', 'pins', 'privateCredentials', 'secrets']) {
    delete safe[key];
  }
  return safe;
};

const cacheFamily = (family: Family): void => {
  try {
    localStorage.setItem('haevn_offline_family_meta', JSON.stringify({
      id: family.id,
      name: family.name,
      timezone: family.timezone,
      schemaVersion: family.schemaVersion,
      contentGeneration: family.contentGeneration,
      contentResetInProgress: family.contentResetInProgress,
    }));
  } catch {
    // IndexedDB is authoritative; this tiny cache only improves the offline shell.
  }
};

export const subscribeToNormalizedFamily = (
  familyId: string,
  onUpdate: (family: Family) => void,
  onError?: RepositoryErrorHandler
): Unsubscribe => {
  let family: Family | null = null;
  let members: User[] | null = null;
  const publish = () => {
    if (!family) return;
    const next = {
      ...family,
      members: members && members.length > 0 ? members : (family.members || []).map(publicMember),
    };
    cacheFamily(next);
    onUpdate(next);
  };

  const familyUnsubscribe = onSnapshot(
    doc(db, 'families', familyId),
    snapshot => {
      if (!snapshot.exists()) return;
      family = publicFamily({ id: snapshot.id, ...snapshot.data() } as Family);
      publish();
    },
    error => onError?.(error)
  );
  const membersUnsubscribe = onSnapshot(
    collection(db, 'families', familyId, 'members'),
    snapshot => {
      members = snapshot.docs.map(member => publicMember({ id: member.id, ...member.data() } as User));
      publish();
    },
    error => onError?.(error)
  );

  return () => {
    familyUnsubscribe();
    membersUnsubscribe();
  };
};

const snapshotRecords = <T>(snapshot: QuerySnapshot<DocumentData>): T[] =>
  snapshot.docs.map(item => ({ id: item.id, ...item.data() } as T));

const dateInTimeZone = (timeZone = 'America/Chicago'): string => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};

export const subscribeToNormalizedData = (
  family: Family,
  user: User,
  onUpdate: (data: AppData) => void,
  onError?: RepositoryErrorHandler
): Unsubscribe => {
  const initial = getInitialData(user);
  let videos: Video[] = [];
  let wishes: Wish[] = [];
  let subscriptions: Subscription[] = [];
  let playback: Array<ChildPlaybackState & { childId: string; videoId: string }> = [];
  let usage: Array<DailyWatchState & { childId: string }> = [];
  let controls: ParentalControls = initial.parentalControls;
  let videoNotes: Array<{ id: string; comments: Video['comments']; contentGeneration?: number }> = [];
  let legacy: AppData | null = null;
  const useLegacyFallback = Number(family.schemaVersion || 1) < 2;

  const publish = () => {
    const contentGeneration = Math.max(0, Number(family.contentGeneration || 0));
    const belongsToCurrentGeneration = (record: unknown): boolean => {
      const candidate = record as { contentGeneration?: unknown } | null;
      return Math.max(0, Number(candidate?.contentGeneration || 0)) === contentGeneration;
    };
    const visibleVideos = family.contentResetInProgress ? [] : videos.filter(belongsToCurrentGeneration);
    const visibleWishes = family.contentResetInProgress ? [] : wishes.filter(belongsToCurrentGeneration);
    const visibleSubscriptions = family.contentResetInProgress ? [] : subscriptions.filter(belongsToCurrentGeneration);
    const visiblePlayback = family.contentResetInProgress ? [] : playback.filter(belongsToCurrentGeneration);
    const visibleUsage = family.contentResetInProgress ? [] : usage.filter(belongsToCurrentGeneration);
    const legacyForCurrentGeneration = contentGeneration === 0 ? legacy : null;
    const playbackByVideo = new Map<string, Record<string, ChildPlaybackState>>();
    for (const item of visiblePlayback) {
      const current = playbackByVideo.get(item.videoId) || {};
      current[item.childId] = {
        status: item.status || 'unseen',
        watchDuration: Number(item.watchDuration || 0),
        positionSeconds: Number(item.positionSeconds || 0),
        totalDuration: Number(item.totalDuration || 0),
        lastWatchedAt: typeof item.lastWatchedAt === 'string'
          ? item.lastWatchedAt
          : (item.lastWatchedAt as unknown as { toDate?: () => Date })?.toDate?.().toISOString(),
        userReaction: item.userReaction,
        chatHistory: item.chatHistory,
      };
      playbackByVideo.set(item.videoId, current);
    }
    const hydratedVideos = (
      visibleVideos.length > 0 || !legacyForCurrentGeneration
        ? visibleVideos
        : legacyForCurrentGeneration.videos
    ).map(video => ({
      ...video,
      comments: user.role === 'parent'
        ? videoNotes.find(notes => notes.id === video.id && belongsToCurrentGeneration(notes))?.comments || []
        : [],
      sourceVideoId: video.sourceVideoId || video.id,
      senderId: video.senderId || video.sender?.id,
      recipientIds: video.recipientIds || video.recipients?.map(recipient => recipient.id) || [],
      childPlayback: {
        ...(video.childPlayback || {}),
        ...(playbackByVideo.get(video.id) || {}),
      },
    }));

    const dailyWatchTimeByChild: Record<string, DailyWatchState> = {};
    for (const item of visibleUsage) {
      const previous = dailyWatchTimeByChild[item.childId];
      if (!previous || item.date >= previous.date) {
        dailyWatchTimeByChild[item.childId] = {
          seconds: Number(item.seconds || 0),
          date: item.date,
          updatedAt: item.updatedAt,
        };
      }
    }

    onUpdate({
      videos: hydratedVideos,
      wishes: visibleWishes.length > 0 || !legacyForCurrentGeneration
        ? visibleWishes
        : legacyForCurrentGeneration.wishes,
      subscriptions: visibleSubscriptions.length > 0 || !legacyForCurrentGeneration
        ? visibleSubscriptions
        : legacyForCurrentGeneration.subscriptions,
      parentalControls: belongsToCurrentGeneration(controls)
        ? controls
        : legacyForCurrentGeneration?.parentalControls || {
            ...initial.parentalControls,
            contentGeneration,
          },
      dailyWatchTime: user.role === 'child'
        ? dailyWatchTimeByChild[user.id]?.seconds || 0
        : 0,
      dailyWatchTimeByChild,
      lastResetDate: new Date().toISOString().slice(0, 10),
    });
  };

  const childQuery = <T>(collectionName: string, field: string): T =>
    query(collection(db, 'families', family.id, collectionName), where(field, '==', user.id)) as T;

  const videoSource = user.role === 'child'
    ? query(collection(db, 'families', family.id, 'videos'), where('recipientIds', 'array-contains', user.id))
    : collection(db, 'families', family.id, 'videos');
  const wishSource = user.role === 'child'
    ? childQuery<ReturnType<typeof query>>('wishes', 'authorId')
    : collection(db, 'families', family.id, 'wishes');
  const playbackSource = user.role === 'child'
    ? childQuery<ReturnType<typeof query>>('playback', 'childId')
    : collection(db, 'families', family.id, 'playback');
  const usageDate = dateInTimeZone(family.timezone);
  const usageSource = user.role === 'child'
    ? query(
        collection(db, 'families', family.id, 'usage'),
        where('childId', '==', user.id),
        where('date', '==', usageDate)
      )
    : query(collection(db, 'families', family.id, 'usage'), where('date', '==', usageDate));

  const listeners: Unsubscribe[] = [
    onSnapshot(videoSource, snapshot => { videos = snapshotRecords<Video>(snapshot); publish(); }, error => onError?.(error)),
    onSnapshot(wishSource, snapshot => { wishes = snapshotRecords<Wish>(snapshot); publish(); }, error => onError?.(error)),
    onSnapshot(collection(db, 'families', family.id, 'subscriptions'), snapshot => {
      subscriptions = snapshotRecords<Subscription>(snapshot);
      publish();
    }, error => onError?.(error)),
    onSnapshot(playbackSource, snapshot => {
      playback = snapshotRecords<ChildPlaybackState & { childId: string; videoId: string }>(snapshot);
      publish();
    }, error => onError?.(error)),
    onSnapshot(usageSource, snapshot => {
      usage = snapshotRecords<DailyWatchState & { childId: string }>(snapshot);
      publish();
    }, error => onError?.(error)),
    onSnapshot(doc(db, 'families', family.id, 'settings', 'controls'), snapshot => {
      if (snapshot.exists()) controls = snapshot.data() as ParentalControls;
      publish();
    }, error => onError?.(error)),
  ];

  if (user.role === 'parent') {
    listeners.push(onSnapshot(collection(db, 'families', family.id, 'videoNotes'), snapshot => {
      videoNotes = snapshotRecords<(typeof videoNotes)[number]>(snapshot);
      publish();
    }, error => onError?.(error)));
  }

  if (useLegacyFallback && user.role === 'parent') {
    listeners.push(onSnapshot(doc(db, 'families', family.id, 'data', 'appData'), snapshot => {
      if (snapshot.exists()) legacy = snapshot.data() as AppData;
      publish();
    }, error => onError?.(error)));
  }

  return () => listeners.forEach(unsubscribe => unsubscribe());
};

export const saveVideo = async (
  familyId: string,
  video: Video,
  contentGeneration = 0
): Promise<void> => {
  const record = stripUndefined({
    ...video,
    contentGeneration,
    sourceVideoId: video.sourceVideoId || video.id,
    sender: publicMember(video.sender),
    senderId: video.senderId || video.sender.id,
    recipients: video.recipients.map(publicMember),
    recipientIds: video.recipientIds || video.recipients.map(recipient => recipient.id),
  });
  delete (record as Partial<Video>).childPlayback;
  const batch = writeBatch(db);
  batch.set(doc(db, 'families', familyId, 'videos', video.id), {
    ...record,
    // Video documents are readable by recipients. Adult notes belong only in
    // the separately protected collection, including when updating a legacy video.
    comments: [],
    updatedAt: serverTimestamp(),
  }, { merge: true });
  if (video.comments?.length) {
    batch.set(doc(db, 'families', familyId, 'videoNotes', video.id), {
      comments: arrayUnion(...video.comments.map(comment => stripUndefined({
        ...comment,
        author: publicMember(comment.author),
      }))),
      contentGeneration,
      updatedAt: serverTimestamp(),
    }, { merge: true });
  }
  await batch.commit();
};

export const saveWish = async (
  familyId: string,
  wish: Wish,
  contentGeneration = 0
): Promise<void> => {
  await setDoc(doc(db, 'families', familyId, 'wishes', wish.id), {
    ...stripUndefined(wish),
    contentGeneration,
    author: publicMember(wish.author),
    authorId: wish.authorId || wish.author.id,
    authorName: wish.author.name,
    updatedAt: serverTimestamp(),
  }, { merge: true });
};

export const saveSubscription = async (
  familyId: string,
  subscription: Subscription,
  contentGeneration = 0
): Promise<void> => {
  await setDoc(doc(db, 'families', familyId, 'subscriptions', subscription.id), {
    ...stripUndefined(subscription),
    contentGeneration,
    updatedAt: serverTimestamp(),
  }, { merge: true });
};

export const saveParentalControls = async (
  familyId: string,
  controls: ParentalControls,
  contentGeneration = 0
): Promise<void> => setDoc(doc(db, 'families', familyId, 'settings', 'controls'), {
  ...stripUndefined(controls),
  contentGeneration,
  updatedAt: serverTimestamp(),
}, { merge: true });

export const updateFamilyConfiguration = async (
  familyId: string,
  updates: Pick<Partial<Family>, 'sharingRules' | 'treeGraph' | 'name'>
): Promise<void> => updateDoc(doc(db, 'families', familyId), {
  ...stripUndefined(updates),
  updatedAt: serverTimestamp(),
});
