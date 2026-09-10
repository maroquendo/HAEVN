// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(message: string, public status: number, public code?: string) { super(message); }
  }
  return { auth: { currentUser: null as any }, offlineAllowed: vi.fn(() => true), apiFetch: vi.fn(), ApiError };
});
vi.mock('../services/firebase', () => ({ auth: mocks.auth, isOfflineAuthAllowed: mocks.offlineAllowed }));
vi.mock('../services/apiClient', () => ({ apiFetch: mocks.apiFetch, ApiError: mocks.ApiError }));
import * as local from '../services/localStore';

const factory = new IDBFactory();
vi.stubGlobal('indexedDB', factory);
let store = local;
let stops: Array<() => void> = [];
let serverDocuments: Record<string, any>;
let generation: number;
const user = (uid = 'parent') => ({ uid, getIdToken: async () => `token-${uid}` });
const setOnline = (online: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
const response = () => ({ documents: structuredClone(serverDocuments), contentGeneration: generation, contentResetInProgress: false });
const raw = async <T>(name: string, operation: 'get' | 'getAll', key?: string): Promise<T> => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('haevn-local-data', 1);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(name), objectStore = transaction.objectStore(name);
      const request = operation === 'get' ? objectStore.get(key!) : objectStore.getAll();
      transaction.oncomplete = () => resolve(request.result); transaction.onerror = () => reject(transaction.error);
    });
  } finally { db.close(); }
};
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const watchVideos = () => {
  const snapshots: Array<Record<string, any>[]> = [], errors: Error[] = [];
  stops.push(store.onSnapshot(store.collection(store.db, 'families', 'family', 'videos'), snapshot => {
    snapshots.push(snapshot.docs.map((document: any) => document.data()));
  }, error => errors.push(error)));
  return { snapshots, errors };
};
const saveVideo = (title: string) => store.setDoc(store.doc(store.db, 'families', 'family', 'videos', 'new_video'), {
  id: 'new_video', title, contentGeneration: generation, updatedAt: store.serverTimestamp(),
});
const mockServer = async (path: string, init?: RequestInit) => {
  if (path.endsWith('/state')) return response();
  const mutation = JSON.parse(String(init?.body));
  for (const operation of mutation.operations) serverDocuments[operation.path] = { ...operation.data, updatedAt: 'server-time' };
  return { saved: true, mutationId: mutation.mutationId };
};
const postCalls = () => mocks.apiFetch.mock.calls.filter(([path]) => path.endsWith('/data'));

beforeEach(async () => {
  vi.useRealTimers(); setOnline(true); mocks.auth.currentUser = user();
  await store.clearLocalDataForUser('parent'); await store.clearLocalDataForUser('other');
  mocks.apiFetch.mockReset(); mocks.apiFetch.mockImplementation(mockServer);
  mocks.offlineAllowed.mockReturnValue(true);
  generation = 2;
  serverDocuments = {
    'families/family': { id: 'family', contentGeneration: 2 },
    'families/family/videos/saved': { id: 'saved', title: 'Saved video', contentGeneration: 2 },
  };
});
afterEach(async () => {
  stops.forEach(stop => stop()); stops = [];
  vi.useRealTimers(); setOnline(true);
  await store.clearLocalDataForUser('parent'); await store.clearLocalDataForUser('other');
  mocks.auth.currentUser = null;
});

describe('local family data synchronization', () => {
  it('cannot cache or publish a response that arrives after logout, including a same-UID new session', async () => {
    const network = deferred<ReturnType<typeof response>>();
    mocks.apiFetch.mockReturnValueOnce(network.promise);
    const watched = watchVideos();
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce());
    window.dispatchEvent(new CustomEvent('haevn-auth-changing', { detail: { uid: 'parent' } }));
    await store.clearLocalDataForUser('parent');
    mocks.auth.currentUser = user();
    network.resolve(response());
    await Promise.resolve(); await Promise.resolve();
    expect(await raw('snapshots', 'get', 'parent|family')).toBeUndefined();
    expect(watched.snapshots.every(snapshot => snapshot.length === 0)).toBe(true);
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });

  it('keeps offline saves durable across module reload and retries the same mutation exactly once', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.at(-1)?.[0]?.title).toBe('Saved video'));
    setOnline(false);
    await saveVideo('Offline draft');
    const pending = await raw<any[]>('mutations', 'getAll');
    expect(pending).toHaveLength(1);
    const confirmed = await raw<any>('snapshots', 'get', 'parent|family');
    expect(confirmed.documents['families/family/videos/new_video']).toBeUndefined();
    expect(watched.snapshots.at(-1)?.some(video => video.title === 'Offline draft')).toBe(true);
    stops.forEach(stop => stop()); stops = [];
    vi.resetModules(); store = await import('../services/localStore');
    const restored = watchVideos();
    await vi.waitFor(() => expect(restored.snapshots.at(-1)?.some(video => video.title === 'Offline draft')).toBe(true));
    setOnline(true);
    await store.flushPendingSaves();
    expect(postCalls()).toHaveLength(1);
    expect(JSON.parse(String(postCalls()[0][1]?.body)).mutationId).toBe(pending[0].id);
    expect(await raw('mutations', 'getAll')).toEqual([]);
    expect(restored.snapshots.at(-1)?.some(video => video.title === 'Offline draft')).toBe(true);
  });

  it('discards stale offline generations without transmitting them or restoring their optimistic data', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.length).toBeGreaterThan(0));
    setOnline(false); await saveVideo('Old generation');
    generation = 3; serverDocuments = { 'families/family': { id: 'family', contentGeneration: 3 } };
    setOnline(true); await store.flushPendingSaves();
    expect(postCalls()).toHaveLength(0);
    expect(await raw('mutations', 'getAll')).toEqual([]);
    expect(watched.snapshots.at(-1)).toEqual([]);
    expect((await raw<any>('snapshots', 'get', 'parent|family')).contentGeneration).toBe(3);
    setOnline(false);
    const again = watchVideos();
    await vi.waitFor(() => expect(again.snapshots.at(-1)).toEqual([]));
  });

  it('clears an old baseline when a reset races a save and the follow-up read loses connectivity', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.length).toBeGreaterThan(0));
    setOnline(false); await saveVideo('Must never reappear'); setOnline(true);
    let stateReads = 0;
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/data')) throw new mocks.ApiError('Reset won the race', 409, 'content_generation_changed');
      if (++stateReads === 1) return response();
      throw new TypeError('Network disconnected');
    });
    await store.flushPendingSaves();
    expect(postCalls()).toHaveLength(1);
    expect(await raw('snapshots', 'get', 'parent|family')).toBeUndefined();
    expect(await raw('mutations', 'getAll')).toEqual([]);
    expect(watched.snapshots.at(-1)).toEqual([]);
  });

  it('removes confirmed and pending family data immediately when membership is revoked', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.length).toBeGreaterThan(0));
    setOnline(false); await saveVideo('Private queued change'); setOnline(true);
    mocks.apiFetch.mockRejectedValue(new mocks.ApiError('Membership revoked', 403, 'family_membership_required'));
    await store.flushPendingSaves();
    expect(watched.snapshots.at(-1)).toEqual([]);
    expect(watched.errors.at(-1)?.message).toBe('Membership revoked');
    expect(await raw('snapshots', 'get', 'parent|family')).toBeUndefined();
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });

  it('serializes polling and simultaneous saves without duplicate or out-of-order transmission', async () => {
    const firstRead = deferred<ReturnType<typeof response>>();
    let active = 0, peak = 0, first = true;
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      active++; peak = Math.max(peak, active);
      try {
        if (first) { first = false; return await firstRead.promise; }
        return await mockServer(path, init);
      } finally { active--; }
    });
    const watched = watchVideos();
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce());
    const one = saveVideo('First'), two = saveVideo('Second');
    firstRead.resolve(response());
    await Promise.all([one, two]);
    expect(peak).toBe(1);
    expect(postCalls()).toHaveLength(2);
    expect(postCalls().map(([, init]) => JSON.parse(String(init?.body)).operations[0].data.title)).toEqual(['First', 'Second']);
    expect(watched.snapshots.at(-1)?.find(video => video.id === 'new_video')?.title).toBe('Second');
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });

  it('retains a failed transport save and retries its original idempotency identifier', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.length).toBeGreaterThan(0));
    setOnline(false); await saveVideo('Retry me'); setOnline(true);
    const queued = await raw<any[]>('mutations', 'getAll');
    let fail = true;
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/data') && fail) throw new mocks.ApiError('Temporarily unavailable', 503, 'unavailable');
      return mockServer(path, init);
    });
    await store.flushPendingSaves();
    expect((await raw<any[]>('mutations', 'getAll'))[0].id).toBe(queued[0].id);
    fail = false; await store.flushPendingSaves();
    expect(postCalls().map(([, init]) => JSON.parse(String(init?.body)).mutationId)).toEqual([queued[0].id, queued[0].id]);
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });

  it('rejects a forbidden edit without clearing an otherwise authorized family or blocking later saves', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.length).toBeGreaterThan(0));
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/data') && JSON.parse(String(init?.body)).operations[0].data.title === 'Forbidden') {
        throw new mocks.ApiError('Recipients not permitted', 403, 'permission_denied');
      }
      return mockServer(path, init);
    });
    await expect(saveVideo('Forbidden')).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await raw('snapshots', 'get', 'parent|family')).toBeDefined();
    expect(watched.snapshots.at(-1)?.some(video => video.id === 'saved')).toBe(true);
    await saveVideo('Allowed');
    expect(watched.snapshots.at(-1)?.find(video => video.id === 'new_video')?.title).toBe('Allowed');
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });

  it('shares one bounded poll among subscriptions and stops after the final unsubscribe', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = watchVideos(), second = watchVideos(), third = watchVideos();
    await vi.waitFor(() => expect(first.snapshots.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(second.snapshots.length).toBeGreaterThan(0));
    expect(mocks.apiFetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.apiFetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1600);
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2));
    expect(third.snapshots.length).toBeGreaterThan(0);
    stops.forEach(stop => stop()); stops = [];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
  });

  it('does not expose another account cache and gives subscribers immutable data copies', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.at(-1)?.length).toBe(1));
    watched.snapshots.at(-1)![0].title = 'Mutated by UI';
    const second = watchVideos();
    await vi.waitFor(() => expect(second.snapshots.at(-1)?.[0]?.title).toBe('Saved video'));
    await store.clearLocalDataForUser('parent'); mocks.auth.currentUser = user('other'); setOnline(false);
    const other = watchVideos();
    await store.flushPendingSaves();
    expect(other.snapshots.flat()).toEqual([]);
    expect(await raw('snapshots', 'get', 'parent|family')).toBeUndefined();
  });

  it('hides expired offline identity data without deleting durable saves awaiting reauthorization', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.at(-1)?.length).toBe(1));
    setOnline(false); await saveVideo('Keep until reauthorized');
    mocks.offlineAllowed.mockReturnValue(false);
    await expect(saveVideo('Lease expired')).rejects.toMatchObject({ code: 'offline_session_expired' });
    expect(watched.snapshots.at(-1)).toEqual([]);
    expect(await raw('mutations', 'getAll')).toHaveLength(1);
    expect(await raw('snapshots', 'get', 'parent|family')).toBeDefined();
    stops.forEach(stop => stop()); stops = [];
    const expired = watchVideos();
    await vi.waitFor(() => expect(mocks.offlineAllowed).toHaveBeenCalled());
    expect(expired.snapshots.flat()).toEqual([]);
    mocks.offlineAllowed.mockReturnValue(true); setOnline(true);
    await store.flushPendingSaves();
    expect(await raw('mutations', 'getAll')).toEqual([]);
    expect(expired.snapshots.at(-1)?.some(video => video.title === 'Keep until reauthorized')).toBe(true);
  });

  it('revalidates preserved pending saves after a freshly authenticated same-UID replacement', async () => {
    const watched = watchVideos();
    await vi.waitFor(() => expect(watched.snapshots.at(-1)?.length).toBe(1));
    setOnline(false); await saveVideo('Keep through reauthentication');
    const before = await raw<any[]>('mutations', 'getAll');
    window.dispatchEvent(new CustomEvent('haevn-auth-changing', { detail: { uid: 'parent', preservePending: true } }));
    await store.clearLocalDataForUser('parent', { preservePending: true });
    expect(await raw('snapshots', 'get', 'parent|family')).toBeUndefined();
    expect((await raw<any[]>('mutations', 'getAll'))[0].id).toBe(before[0].id);
    mocks.auth.currentUser = user(); setOnline(true);
    await store.flushPendingSaves();
    expect(mocks.apiFetch.mock.calls.at(-3)?.[0]).toMatch(/\/state$/);
    expect(postCalls()).toHaveLength(1);
    expect(JSON.parse(String(postCalls()[0][1]?.body)).mutationId).toBe(before[0].id);
    expect(await raw('mutations', 'getAll')).toEqual([]);
  });
});
