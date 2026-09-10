import { Family, PlaybackProgressUpdate, User, Video } from '../types';
import { ApiError, apiFetch } from './apiClient';
import { auth, isOfflineAuthAllowed, signInChildWithCustomToken } from './firebase';

const newRequestId = (): string => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export interface AuthenticatedSession {
  familyId: string;
  role: 'parent' | 'child';
  member: User;
  family: Family;
}

export const getAuthenticatedSession = async (): Promise<AuthenticatedSession | null> => {
  const user = auth.currentUser;
  if (!user) throw new ApiError('You must be signed in.', 401, 'auth_required');
  const token = await user.getIdToken();
  const cacheKey = 'haevn_local_family_session_v1';
  try {
    const response = await apiFetch<{ session: AuthenticatedSession | null }>('/api/session');
    if (auth.currentUser !== user) throw new ApiError('The active account changed.', 401, 'local_session_ended');
    try {
      if (response.session) localStorage.setItem(cacheKey, JSON.stringify({ version: 1, uid: user.uid, token, savedAt: Date.now(), session: response.session }));
      else localStorage.removeItem(cacheKey);
    } catch { /* Online access still works when browser storage is unavailable. */ }
    return response.session;
  } catch (error) {
    if (auth.currentUser !== user) throw new ApiError('The active account changed.', 401, 'local_session_ended');
    const retryable = error instanceof ApiError ? error.status >= 500 || error.status === 408
      : error instanceof TypeError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
    if (retryable && isOfflineAuthAllowed()) {
      try {
        const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
        const session = cached?.session as AuthenticatedSession | undefined;
        if (cached?.version === 1 && cached.uid === user.uid && cached.token === token
          && Number.isFinite(cached.savedAt) && cached.savedAt <= Date.now() + 60_000 && Date.now() - cached.savedAt <= 8 * 3600000
          && session?.familyId && session.family?.id === session.familyId
          && session.member?.status === 'active' && session.member.suspended !== true && !session.family.deletionPending
          && session.role === session.member.role && (session.role === 'child' || session.member.id === user.uid)
          && session.family.members?.some(member => member.id === session.member.id && member.status === 'active' && !member.suspended)) return session;
      } catch { /* An invalid offline cache grants no access. */ }
    }
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      try { localStorage.removeItem(cacheKey); } catch { /* Storage unavailable. */ }
    }
    throw error;
  }
};

export const bootstrapParentFamily = async (displayName?: string): Promise<Family> => {
  const response = await apiFetch<{ family: Family }>('/api/families/bootstrap', {
    method: 'POST',
    body: JSON.stringify({ displayName: displayName?.trim() || undefined }),
  });
  return response.family;
};

export interface ChildLoginCredentials {
  firstName: string;
  pin: string;
}

export const activateChildSession = async (
  credentials: ChildLoginCredentials
): Promise<{ user: User; familyId: string }> => {
  const response = await apiFetch<{ customToken: string; user: User; familyId: string }>(
    '/api/child-sessions',
    {
      method: 'POST',
      body: JSON.stringify({
        firstName: credentials.firstName.trim(),
        pin: credentials.pin.trim(),
      }),
    },
    { auth: false }
  );
  await signInChildWithCustomToken(response.customToken);
  return { user: response.user, familyId: response.familyId };
};

export const createChildProfile = async (
  familyId: string,
  name: string,
  relationship?: string
): Promise<User> => {
  const response = await apiFetch<{ user: User; pin: string }>(
    `/api/families/${encodeURIComponent(familyId)}/children`,
    {
      method: 'POST',
      body: JSON.stringify({ name: name.trim(), relationship: relationship?.trim() || undefined }),
    }
  );
  return { ...response.user, joinPin: response.pin };
};

export const resetChildCredential = async (familyId: string, childId: string): Promise<string> => {
  const response = await apiFetch<{ pin: string }>(
    `/api/families/${encodeURIComponent(familyId)}/children/${encodeURIComponent(childId)}/pin`,
    { method: 'POST' }
  );
  return response.pin;
};

export const setChildSuspended = async (
  familyId: string,
  childId: string,
  suspended: boolean
): Promise<void> => {
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/children/${encodeURIComponent(childId)}/suspension`,
    { method: 'PUT', body: JSON.stringify({ suspended }) }
  );
};

export const deleteChildProfile = async (familyId: string, childId: string): Promise<void> => {
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/children/${encodeURIComponent(childId)}`,
    { method: 'DELETE' }
  );
};

export const updateAdultOrChildProfile = async (
  familyId: string,
  memberId: string,
  updates: Pick<Partial<User>, 'name' | 'relationship'>
): Promise<{ updated: boolean; pin?: string }> => {
  return apiFetch<{ updated: boolean; pin?: string }>(
    `/api/families/${encodeURIComponent(familyId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'PATCH', body: JSON.stringify(updates) }
  );
};

export const deleteAdultMember = async (familyId: string, memberId: string): Promise<void> => {
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' }
  );
};

/** Permanently removes an owner-only family and the currently signed-in owner account. */
export const deleteOwnedFamily = async (familyId: string, confirmation: string): Promise<void> => {
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/account`,
    {
      method: 'DELETE',
      body: JSON.stringify({ confirmation: confirmation.trim() }),
    },
    { auth: true, timeoutMs: 10 * 60 * 1_000 }
  );
};

/** Deletes family content/history/media while retaining members and credentials. */
export const resetOwnedFamilyContent = async (familyId: string): Promise<number> => {
  const storageKey = `haevn_content_reset_request:${familyId}`;
  const now = Date.now();
  let requestId = newRequestId();
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || 'null') as {
      requestId?: unknown;
      createdAt?: unknown;
    } | null;
    if (stored
      && typeof stored.requestId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(stored.requestId)
      && typeof stored.createdAt === 'number'
      && now - stored.createdAt >= 0
      && now - stored.createdAt < 15 * 60 * 1_000) {
      requestId = stored.requestId;
    } else {
      localStorage.setItem(storageKey, JSON.stringify({ requestId, createdAt: now }));
    }
  } catch {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ requestId, createdAt: now }));
    } catch {
      // The server still protects a single request when storage is unavailable.
    }
  }
  const result = await apiFetch<{ reset: boolean; contentGeneration: number }>(
    `/api/families/${encodeURIComponent(familyId)}/content`,
    { method: 'DELETE', body: JSON.stringify({ confirmation: 'RESET', requestId }) },
    { auth: true, timeoutMs: 10 * 60 * 1_000 }
  );
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // No durable idempotency key was stored on this device.
  }
  return result.contentGeneration;
};

const deleteContentRecord = async (
  familyId: string,
  collection: 'videos' | 'wishes' | 'subscriptions',
  recordId: string,
  contentGeneration: number
): Promise<void> => {
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/${collection}/${encodeURIComponent(recordId)}`,
    {
      method: 'DELETE',
      body: JSON.stringify({ contentGeneration }),
    }
  );
};

export const deleteFamilyVideo = async (
  familyId: string,
  videoId: string,
  contentGeneration: number
): Promise<void> => deleteContentRecord(familyId, 'videos', videoId, contentGeneration);

export const deleteFamilyWish = async (
  familyId: string,
  wishId: string,
  contentGeneration: number
): Promise<void> => deleteContentRecord(familyId, 'wishes', wishId, contentGeneration);

export const deleteFamilySubscription = async (
  familyId: string,
  subscriptionId: string,
  contentGeneration: number
): Promise<void> => deleteContentRecord(familyId, 'subscriptions', subscriptionId, contentGeneration);

export const configureParentPin = async (familyId: string, pin: string): Promise<void> => {
  await apiFetch(`/api/families/${encodeURIComponent(familyId)}/parent-pin`, {
    method: 'PUT',
    body: JSON.stringify({ pin }),
  });
};

export const checkParentPin = async (familyId: string, pin: string): Promise<boolean> => {
  const response = await apiFetch<{ valid: boolean }>(
    `/api/families/${encodeURIComponent(familyId)}/parent-pin/verify`,
    { method: 'POST', body: JSON.stringify({ pin }) }
  );
  return response.valid;
};

export const parentPinIsConfigured = async (familyId: string): Promise<boolean> => {
  const response = await apiFetch<{ configured: boolean }>(
    `/api/families/${encodeURIComponent(familyId)}/parent-pin`
  );
  return response.configured;
};

export interface PlaybackProgressResult {
  totalUsageSeconds: number;
  locked: boolean;
  reason: 'timeLimit' | 'schedule' | null;
  date: string;
  contentGeneration?: number;
}

type QueuedPlaybackUpdate = PlaybackProgressUpdate & { eventId: string; contentGeneration: number };
const MAX_PENDING_PLAYBACK_UPDATES = 100;
const PENDING_PLAYBACK_PREFIX = 'haevn_pending_playback';
const playbackSendChains = new Map<string, Promise<void>>();
const playbackFlushes = new Map<string, Promise<number>>();

const newPlaybackEventId = (): string => {
  return newRequestId();
};

const pendingPlaybackKey = (familyId: string): string =>
  `${PENDING_PLAYBACK_PREFIX}:${familyId}:${auth.currentUser?.uid || 'pending-session'}`;

const readPendingPlayback = (familyId: string): QueuedPlaybackUpdate[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(pendingPlaybackKey(familyId)) || '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is QueuedPlaybackUpdate => Boolean(
      item && typeof item === 'object'
      && typeof (item as QueuedPlaybackUpdate).eventId === 'string'
      && typeof (item as QueuedPlaybackUpdate).videoId === 'string'
      && typeof (item as QueuedPlaybackUpdate).watchedSecondsDelta === 'number'
      && typeof (item as QueuedPlaybackUpdate).occurredAt === 'string'
    )).map(item => ({
      ...item,
      contentGeneration: Number.isInteger(item.contentGeneration) && item.contentGeneration >= 0
        ? item.contentGeneration
        : 0,
    })).slice(-MAX_PENDING_PLAYBACK_UPDATES);
  } catch {
    return [];
  }
};

const writePendingPlayback = (familyId: string, updates: QueuedPlaybackUpdate[]): void => {
  try {
    const key = pendingPlaybackKey(familyId);
    if (updates.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(updates.slice(-MAX_PENDING_PLAYBACK_UPDATES)));
  } catch {
    // A storage-disabled browser can still use the immediate request path.
  }
};

const queuePlaybackUpdate = (familyId: string, update: QueuedPlaybackUpdate): void => {
  const queued = readPendingPlayback(familyId);
  if (!queued.some(item => item.eventId === update.eventId)) queued.push(update);
  writePendingPlayback(familyId, queued);
};

const removeQueuedPlaybackUpdate = (familyId: string, eventId: string): void => {
  writePendingPlayback(
    familyId,
    readPendingPlayback(familyId).filter(item => item.eventId !== eventId)
  );
};

const isRetryablePlaybackError = (error: unknown): boolean => error instanceof TypeError
  || (error instanceof ApiError && (error.status === 408 || error.status === 429 || error.status >= 500));

const sendPlaybackProgress = async (
  familyId: string,
  payload: QueuedPlaybackUpdate
): Promise<PlaybackProgressResult> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await apiFetch(
        `/api/families/${encodeURIComponent(familyId)}/playback/progress`,
        { method: 'POST', body: JSON.stringify(payload) }
      );
    } catch (error) {
      lastError = error;
      if (!isRetryablePlaybackError(error) || attempt === 2) throw error;
      await new Promise(resolve => globalThis.setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError;
};

const serializePlaybackSend = <T>(familyId: string, operation: () => Promise<T>): Promise<T> => {
  const key = pendingPlaybackKey(familyId);
  const previous = playbackSendChains.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.then(() => undefined, () => undefined);
  playbackSendChains.set(key, settled);
  void settled.then(() => {
    if (playbackSendChains.get(key) === settled) playbackSendChains.delete(key);
  });
  return current;
};

export const persistPlaybackProgress = async (
  familyId: string,
  update: PlaybackProgressUpdate
): Promise<PlaybackProgressResult> => {
  const payload: QueuedPlaybackUpdate = {
    ...update,
    eventId: update.eventId || newPlaybackEventId(),
    contentGeneration: Number.isInteger(update.contentGeneration) && Number(update.contentGeneration) >= 0
      ? Number(update.contentGeneration)
      : 0,
  };
  queuePlaybackUpdate(familyId, payload);
  try {
    const result = await serializePlaybackSend(familyId, () => sendPlaybackProgress(familyId, payload));
    removeQueuedPlaybackUpdate(familyId, payload.eventId);
    return result;
  } catch (error) {
    // Validation/authorization failures will not heal with another retry and
    // must not poison the durable queue forever. Transient failures stay queued.
    if (!isRetryablePlaybackError(error)) removeQueuedPlaybackUpdate(familyId, payload.eventId);
    throw error;
  }
};

/** Replay progress that survived a close, reload, or temporary outage. */
export const flushPendingPlaybackProgress = async (familyId: string): Promise<number> => {
  const key = pendingPlaybackKey(familyId);
  const existing = playbackFlushes.get(key);
  if (existing) return existing;

  const flush = (async () => {
    let delivered = 0;
    for (const payload of readPendingPlayback(familyId)) {
      try {
        await serializePlaybackSend(familyId, () => sendPlaybackProgress(familyId, payload));
        removeQueuedPlaybackUpdate(familyId, payload.eventId);
        delivered += 1;
      } catch (error) {
        if (!isRetryablePlaybackError(error)) {
          removeQueuedPlaybackUpdate(familyId, payload.eventId);
          continue;
        }
        throw error;
      }
    }
    return delivered;
  })();
  playbackFlushes.set(key, flush);
  try {
    return await flush;
  } finally {
    if (playbackFlushes.get(key) === flush) playbackFlushes.delete(key);
  }
};

export const getPlaybackStatus = async (familyId: string): Promise<PlaybackProgressResult> =>
  apiFetch(`/api/families/${encodeURIComponent(familyId)}/playback/status`);

export const persistVideoInteraction = async (
  familyId: string,
  childId: string,
  video: Video,
  contentGeneration = 0
): Promise<void> => {
  const childState = video.childPlayback?.[childId];
  await apiFetch(
    `/api/families/${encodeURIComponent(familyId)}/videos/${encodeURIComponent(video.id)}/interaction`,
    {
      method: 'PUT',
      body: JSON.stringify({
        userReaction: childState?.userReaction ?? video.userReaction ?? null,
        chatHistory: childState?.chatHistory ?? video.chatHistory ?? [],
        contentGeneration,
      }),
    }
  );
};

export const requestAdultAiHelp = async (
  familyId: string,
  video: Pick<Video, 'id' | 'title'>
): Promise<void> => {
  await apiFetch(`/api/families/${encodeURIComponent(familyId)}/notifications/ai-help`, {
    method: 'POST',
    body: JSON.stringify({ videoId: video.id, videoTitle: video.title }),
  });
};
