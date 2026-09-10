import { apiFetch, ApiError } from './apiClient';
import { auth, isOfflineAuthAllowed } from './firebase';

export type DocumentData = Record<string, any>;
export type Unsubscribe = () => void;
export interface QuerySnapshot<T = DocumentData> { docs: Array<{ id: string; data(): T }>; }
type Filter = { field: string; operator: string; value: unknown };
interface Reference { path: string; kind: 'document' | 'collection'; filters: Filter[] }
interface Operation { path: string; data: DocumentData; merge?: boolean; update?: boolean }
interface Mutation { id: string; uid: string; familyId: string; createdAt: number; operations: Operation[] }
interface Session { uid: string; user: NonNullable<typeof auth.currentUser>; epoch: number }
interface SnapshotCache {
  version: 2; uid: string; familyId: string; documents: Record<string, DocumentData>;
  contentGeneration: number; contentResetInProgress: boolean; savedAt: number;
}
interface Hub {
  session: Session; familyId: string; documents: Record<string, DocumentData>; baseline?: SnapshotCache;
  listeners: Set<() => void>; errors: Set<(error: Error) => void>; timer?: ReturnType<typeof setTimeout>;
  stopped: boolean; scheduled: boolean;
}

const copy = <T>(value: T): T => value === undefined ? value : structuredClone(value);
const validId = (value: string) => /^[A-Za-z0-9_-]{1,180}$/.test(value);
const reference = (parts: string[], kind: Reference['kind']): Reference => {
  const path = parts.join('/'), segments = path.split('/');
  if (segments[0] !== 'families' || !validId(segments[1] || '') || segments.some(part => !validId(part))
    || segments.length % 2 !== (kind === 'document' ? 0 : 1)) throw new Error('Invalid family document path.');
  return { path, kind, filters: [] };
};
export const db = {};
export const doc = (_database: unknown, ...parts: string[]): Reference => reference(parts, 'document');
export const collection = (_database: unknown, ...parts: string[]): Reference => reference(parts, 'collection');
export const where = (field: string, operator: string, value: unknown): Filter => {
  if (!field || !['==', 'array-contains'].includes(operator)) throw new Error('Unsupported local query filter.');
  return { field, operator, value: copy(value) };
};
export const query = (source: Reference, ...filters: Filter[]): Reference => ({ ...source, filters: [...source.filters, ...filters] });
export const serverTimestamp = () => ({ $op: 'timestamp' });
export const arrayUnion = (...values: unknown[]) => ({ $op: 'arrayUnion', values: copy(values) });

let databasePromise: Promise<IDBDatabase> | undefined;
const database = (): Promise<IDBDatabase> => {
  if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open('haevn-local-data', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('snapshots');
      request.result.createObjectStore('mutations', { keyPath: 'id' });
    };
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); databasePromise = undefined; }; resolve(request.result); };
    request.onerror = () => { databasePromise = undefined; reject(request.error || new Error('Offline storage is unavailable.')); };
    request.onblocked = () => { databasePromise = undefined; reject(new Error('Close other HAEVN tabs to enable offline storage.')); };
  });
  return databasePromise;
};
const epochs = new Map<string, number>();
const lanes = new Map<string, Promise<unknown>>();
const hubs = new Map<string, Hub>();
const keyFor = (uid: string, familyId: string) => `${uid}|${familyId}`;
const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const session = (): Session => {
  const user = auth.currentUser;
  if (!user) throw new ApiError('You must be signed in to save.', 401, 'auth_required');
  return { uid: user.uid, user, epoch: epochs.get(user.uid) || 0 };
};
const current = (scope: Session): boolean => auth.currentUser === scope.user && (epochs.get(scope.uid) || 0) === scope.epoch;
const assertCurrent = (scope: Session): void => {
  if (!current(scope)) throw new ApiError('This family session has ended.', 401, 'local_session_ended');
};
const cached = async <T>(store: string, operation: 'get' | 'put' | 'delete' | 'getAll', key?: IDBValidKey, value?: unknown, scope?: Session): Promise<T> => {
  const connection = await database();
  if (scope) assertCurrent(scope);
  return new Promise((resolve, reject) => {
    const transaction = connection.transaction(store, ['get', 'getAll'].includes(operation) ? 'readonly' : 'readwrite');
    const target = transaction.objectStore(store);
    const request = operation === 'get' ? target.get(key!) : operation === 'delete' ? target.delete(key!)
      : operation === 'getAll' ? target.getAll() : key === undefined ? target.put(value) : target.put(value, key);
    transaction.oncomplete = () => {
      if (scope && !current(scope)) reject(new ApiError('This family session has ended.', 401, 'local_session_ended'));
      else resolve(request.result as T);
    };
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Offline storage could not be saved.'));
  });
};
const deleteScope = async (uid: string, familyId?: string, preservePending = false): Promise<void> => {
  const connection = await database();
  await new Promise<void>((resolve, reject) => {
    const transaction = connection.transaction(['snapshots', 'mutations'], 'readwrite');
    const snapshots = transaction.objectStore('snapshots').openCursor();
    snapshots.onsuccess = () => {
      const cursor = snapshots.result;
      if (!cursor) return;
      if (typeof cursor.key === 'string' && (familyId ? cursor.key === keyFor(uid, familyId) : cursor.key.startsWith(`${uid}|`))) cursor.delete();
      cursor.continue();
    };
    if (!preservePending) {
      const mutations = transaction.objectStore('mutations').openCursor();
      mutations.onsuccess = () => {
        const cursor = mutations.result;
        if (!cursor) return;
        if (cursor.value.uid === uid && (!familyId || cursor.value.familyId === familyId)) cursor.delete();
        cursor.continue();
      };
    }
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Offline data could not be cleared.'));
  });
};

/** Invalidate in-flight work synchronously, before waiting for IndexedDB. */
export const clearLocalDataForUser = async (uid: string, options: { preservePending?: boolean } = {}): Promise<void> => {
  epochs.set(uid, (epochs.get(uid) || 0) + 1);
  lanes.delete(uid);
  for (const [key, hub] of hubs) if (hub.session.uid === uid) {
    hub.documents = {}; hub.baseline = undefined;
    hub.listeners.forEach(listener => listener());
    hub.stopped = true; clearTimeout(hub.timer); hubs.delete(key);
  }
  await deleteScope(uid, undefined, options.preservePending === true);
};
const serialize = <T>(scope: Session, work: () => Promise<T>): Promise<T> => {
  const previous = lanes.get(scope.uid) || Promise.resolve();
  const result = previous.catch(() => undefined).then(async () => {
    assertCurrent(scope);
    const run = async () => { assertCurrent(scope); return work(); };
    return typeof navigator !== 'undefined' && navigator.locks?.request
      ? navigator.locks.request(`haevn-data-${scope.uid}`, { mode: 'exclusive' }, run) : run();
  });
  lanes.set(scope.uid, result);
  void result.finally(() => { if (lanes.get(scope.uid) === result) lanes.delete(scope.uid); }).catch(() => undefined);
  return result;
};
const notifySaves = (details: { pending?: number; error?: string }) => {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('haevn-save-status', { detail: details }));
};
const retryable = (error: unknown) => !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
const authorizationFailure = (error: unknown) => error instanceof ApiError && (error.status === 401
  || (error.status === 403 && !['permission_denied', 'owner_required'].includes(error.code || '')));
const errorValue = (error: unknown) => error instanceof Error ? error : new Error('A family change could not be applied.');
const pendingFor = async (scope: Session, familyId?: string): Promise<Mutation[]> => {
  const pending = await cached<Mutation[]>('mutations', 'getAll', undefined, undefined, scope);
  return pending.filter(item => item.uid === scope.uid && (!familyId || item.familyId === familyId)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
};
const mutationMatches = (mutation: Mutation, baseline: SnapshotCache): boolean => !baseline.contentResetInProgress && mutation.operations.every(operation => {
  if (operation.path.split('/').length !== 4) return true;
  const generation = operation.data.contentGeneration ?? 0;
  return Number.isSafeInteger(generation) && generation === baseline.contentGeneration;
});
const stable = (value: any): string => {
  const sort = (item: any): any => Array.isArray(item) ? item.map(sort) : item && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(value));
};
const applyOperations = (documents: Record<string, DocumentData>, mutation: Mutation) => {
  for (const operation of mutation.operations) {
    if (operation.update && !documents[operation.path]) continue;
    const before = documents[operation.path] || {};
    const next: DocumentData = operation.merge || operation.update ? copy(before) : {};
    for (const [field, value] of Object.entries(operation.data)) {
      if (['__proto__', 'prototype', 'constructor'].includes(field)) throw new Error('Invalid data field.');
      if (value && typeof value === 'object' && value.$op === 'timestamp') next[field] = new Date(mutation.createdAt).toISOString();
      else if (value && typeof value === 'object' && value.$op === 'arrayUnion') {
        const existing = Array.isArray(before[field]) ? copy(before[field]) : [];
        for (const item of value.values) if (!existing.some((other: unknown) => stable(other) === stable(item))) existing.push(copy(item));
        next[field] = existing;
      } else next[field] = copy(value);
    }
    documents[operation.path] = next;
  }
};
const updateHub = (scope: Session, familyId: string, baseline: SnapshotCache, pending: Mutation[]): void => {
  assertCurrent(scope);
  const hub = hubs.get(keyFor(scope.uid, familyId));
  if (!hub || hub.stopped || hub.session.user !== scope.user || hub.session.epoch !== scope.epoch) return;
  hub.baseline = baseline; hub.documents = copy(baseline.documents);
  for (const mutation of pending) if (mutationMatches(mutation, baseline)) applyOperations(hub.documents, mutation);
  hub.listeners.forEach(listener => listener());
};
const parseState = (scope: Session, familyId: string, state: any): SnapshotCache => {
  const generation = state?.contentGeneration ?? state?.documents?.[`families/${familyId}`]?.contentGeneration;
  if (!state?.documents || typeof state.documents !== 'object' || Array.isArray(state.documents)
    || !Number.isSafeInteger(generation) || generation < 0) throw new ApiError('Invalid family state response.', 502, 'invalid_response');
  for (const path of Object.keys(state.documents)) if (path !== `families/${familyId}` && !path.startsWith(`families/${familyId}/`)) throw new ApiError('Invalid family state response.', 502, 'invalid_response');
  return { version: 2, uid: scope.uid, familyId, documents: copy(state.documents), contentGeneration: generation,
    contentResetInProgress: state.contentResetInProgress === true || state.documents[`families/${familyId}`]?.contentResetInProgress === true, savedAt: Date.now() };
};
const readCache = async (scope: Session, familyId: string, requireOfflineLease = false): Promise<SnapshotCache | undefined> => {
  if (requireOfflineLease && !isOfflineAuthAllowed()) {
    const failure = new ApiError('Reconnect to confirm your session before using offline family data.', 503, 'offline_session_expired');
    const hub = hubs.get(keyFor(scope.uid, familyId));
    if (hub && (hub.baseline || Object.keys(hub.documents).length)) {
      hub.baseline = undefined; hub.documents = {}; hub.listeners.forEach(listener => listener());
      hub.errors.forEach(listener => listener(failure));
    }
    // Keep the durable queue for successful reauthorization. An expired local
    // lease is not proof that the server revoked this family membership.
    throw failure;
  }
  const value = await cached<SnapshotCache | undefined>('snapshots', 'get', keyFor(scope.uid, familyId), undefined, scope);
  if (!value || value.version !== 2 || value.uid !== scope.uid || value.familyId !== familyId
    || !Number.isSafeInteger(value.contentGeneration) || !value.documents) return undefined;
  return value;
};
const clearFamily = async (scope: Session, familyId: string, error: unknown): Promise<void> => {
  if (!current(scope)) return;
  const hub = hubs.get(keyFor(scope.uid, familyId));
  if (hub) {
    hub.documents = {}; hub.baseline = undefined; hub.listeners.forEach(listener => listener());
    hub.errors.forEach(listener => listener(errorValue(error)));
    hub.stopped = true; clearTimeout(hub.timer); hubs.delete(keyFor(scope.uid, familyId));
  }
  await deleteScope(scope.uid, familyId);
};

/** Called only within this identity's serialized lane. */
const synchronizeFamily = async (scope: Session, familyId: string, requiredMutation?: string): Promise<void> => {
  assertCurrent(scope);
  let baseline: SnapshotCache | undefined;
  try {
    if (offline()) {
      baseline = await readCache(scope, familyId, true);
      if (baseline) updateHub(scope, familyId, baseline, await pendingFor(scope, familyId));
      return;
    }
    const fetchState = async () => {
      assertCurrent(scope);
      const state = await apiFetch(`/api/families/${encodeURIComponent(familyId)}/state`);
      assertCurrent(scope);
      const next = parseState(scope, familyId, state);
      await cached('snapshots', 'put', keyFor(scope.uid, familyId), next, scope).catch(error => { assertCurrent(scope); if (offline()) throw error; });
      return next;
    };
    baseline = await fetchState();
    let pending = await pendingFor(scope, familyId).catch(() => [] as Mutation[]);
    assertCurrent(scope);
    let wrote = false;
    let requiredError: unknown;
    for (const mutation of pending) {
      assertCurrent(scope);
      let failure: unknown;
      const generationWasCurrent = mutationMatches(mutation, baseline);
      try {
        if (!generationWasCurrent) throw new ApiError('This pending save belongs to an earlier family content version and was discarded.', 409, 'content_generation_changed');
        await apiFetch(`/api/families/${encodeURIComponent(familyId)}/data`, { method: 'POST', body: JSON.stringify({ mutationId: mutation.id, operations: mutation.operations }) });
        assertCurrent(scope); wrote = true;
      } catch (error) { failure = error; }
      assertCurrent(scope);
      if (failure && retryable(failure)) { if (mutation.id === requiredMutation) requiredError = failure; break; }
      await cached('mutations', 'delete', mutation.id, undefined, scope);
      if (failure) {
        notifySaves({ error: errorValue(failure).message });
        if (mutation.id === requiredMutation) requiredError = failure;
        if (authorizationFailure(failure)) { await clearFamily(scope, familyId, failure); throw failure; }
        hubs.get(keyFor(scope.uid, familyId))?.errors.forEach(listener => listener(errorValue(failure)));
        if (generationWasCurrent && failure instanceof ApiError
          && ['content_generation_changed', 'content_reset_in_progress'].includes(failure.code || '')) {
          // A reset may commit between GET and POST. Discard the now-untrusted
          // baseline before attempting another read, including on network loss.
          baseline = undefined;
          await cached('snapshots', 'delete', keyFor(scope.uid, familyId), undefined, scope);
          const hub = hubs.get(keyFor(scope.uid, familyId));
          if (hub) { hub.baseline = undefined; hub.documents = {}; hub.listeners.forEach(listener => listener()); }
          baseline = await fetchState();
        }
      }
    }
    if (wrote) baseline = await fetchState();
    pending = await pendingFor(scope, familyId).catch(() => [] as Mutation[]);
    assertCurrent(scope);
    updateHub(scope, familyId, baseline, pending);
    notifySaves({ pending: (await pendingFor(scope)).length });
    if (requiredError) throw requiredError;
    if (requiredMutation && pending.some(item => item.id === requiredMutation)) throw new ApiError('Your change is saved on this device and will retry when the connection recovers.', 503, 'save_pending');
  } catch (error) {
    if (!current(scope)) throw error;
    if (authorizationFailure(error) || (error instanceof ApiError && ((error.status === 404 && error.code !== 'record_not_found') || error.code === 'family_deletion_pending'))) {
      await clearFamily(scope, familyId, error);
    } else {
      baseline = baseline || await readCache(scope, familyId, true).catch(() => undefined);
      if (baseline) updateHub(scope, familyId, baseline, await pendingFor(scope, familyId).catch(() => []));
    }
    throw error;
  }
};

export const flushPendingSaves = async (): Promise<void> => {
  if (offline() || !auth.currentUser) return;
  const scope = session();
  return serialize(scope, async () => {
    const pending = await pendingFor(scope);
    for (const familyId of new Set(pending.map(item => item.familyId))) {
      if (!current(scope)) return;
      try { await synchronizeFamily(scope, familyId); }
      catch (error) { if (retryable(error)) break; }
    }
  });
};
const schedule = (hub: Hub, immediately = false): void => {
  if (hub.stopped || !current(hub.session) || hub.scheduled) return;
  clearTimeout(hub.timer);
  const poll = () => {
    if (hub.stopped || !current(hub.session)) return;
    hub.scheduled = true;
    void serialize(hub.session, () => synchronizeFamily(hub.session, hub.familyId)).catch(() => undefined).finally(() => {
      hub.scheduled = false;
      if (!hub.stopped && current(hub.session)) schedule(hub);
    });
  };
  if (immediately) poll(); else hub.timer = setTimeout(poll, offline() ? 10_000 : 2500);
};
const nestedField = (record: DocumentData, field: string): any => field.split('.').reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : undefined, record as any);
export function onSnapshot(source: Reference, callback: (snapshot: any) => void, onError?: (error: Error) => void): Unsubscribe {
  let scope: Session;
  try { scope = session(); } catch (error) { queueMicrotask(() => onError?.(errorValue(error))); return () => undefined; }
  const familyId = source.path.split('/')[1], key = keyFor(scope.uid, familyId);
  let hub = hubs.get(key);
  if (hub && (hub.session.user !== scope.user || hub.session.epoch !== scope.epoch)) { hub.stopped = true; clearTimeout(hub.timer); hubs.delete(key); hub = undefined; }
  const created = !hub;
  if (!hub) { hub = { session: scope, familyId, documents: {}, listeners: new Set(), errors: new Set(), stopped: false, scheduled: false }; hubs.set(key, hub); }
  const active = hub;
  let subscribed = true;
  const emit = () => {
    if (!subscribed || active.stopped || auth.currentUser !== scope.user) return;
    if (source.kind === 'document') {
      const data = copy(active.documents[source.path]);
      callback({ id: source.path.split('/').at(-1), exists: () => data !== undefined, data: () => copy(data) });
    } else {
      const prefix = `${source.path}/`;
      const docs = Object.entries(active.documents).filter(([path, record]) => path.startsWith(prefix)
        && !path.slice(prefix.length).includes('/') && source.filters.every(filter => filter.operator === '=='
          ? stable(nestedField(record, filter.field)) === stable(filter.value)
          : Array.isArray(nestedField(record, filter.field)) && nestedField(record, filter.field).some((value: unknown) => stable(value) === stable(filter.value))))
        .sort(([left], [right]) => left.localeCompare(right)).map(([path, record]) => { const data = copy(record); return { id: path.slice(prefix.length), data: () => copy(data) }; });
      callback({ docs });
    }
  };
  active.listeners.add(emit); if (onError) active.errors.add(onError);
  if (created) schedule(active, true); else queueMicrotask(emit);
  return () => {
    subscribed = false; active.listeners.delete(emit); if (onError) active.errors.delete(onError);
    if (!active.listeners.size) { active.stopped = true; clearTimeout(active.timer); if (hubs.get(key) === active) hubs.delete(key); }
  };
}

const commit = async (operations: Operation[]): Promise<void> => {
  const scope = session(), familyId = operations[0]?.path.split('/')[1];
  if (!operations.length || operations.length > 10 || !validId(familyId || '')
    || operations.some(item => reference([item.path], 'document').path.split('/')[1] !== familyId)) throw new Error('A save must belong to one family.');
  const immutableOperations = copy(operations);
  return serialize(scope, async () => {
    const existing = await pendingFor(scope);
    const mutation: Mutation = { id: crypto.randomUUID(), uid: scope.uid, familyId, operations: immutableOperations,
      createdAt: Math.max(Date.now(), ...existing.map(item => item.createdAt + 1)) };
    if (offline() && !isOfflineAuthAllowed()) await readCache(scope, familyId, true);
    const baseline = hubs.get(keyFor(scope.uid, familyId))?.baseline || await readCache(scope, familyId, offline());
    if (offline() && (!baseline || !mutationMatches(mutation, baseline))) throw new ApiError('Connect once to confirm this family content version before saving offline.', 409, 'offline_generation_unverified');
    // Every accepted save is durable before networking or optimistic display.
    await cached('mutations', 'put', undefined, mutation, scope);
    if (offline()) {
      updateHub(scope, familyId, baseline!, [...existing.filter(item => item.familyId === familyId), mutation]);
      notifySaves({ pending: existing.length + 1 }); return;
    }
    await synchronizeFamily(scope, familyId, mutation.id);
  });
};
export const setDoc = (reference: Reference, data: DocumentData, options: { merge?: boolean } = {}) => commit([{ path: reference.path, data, ...options }]);
export const updateDoc = (reference: Reference, data: DocumentData) => commit([{ path: reference.path, data, update: true }]);
export const writeBatch = (_database: unknown) => {
  const operations: Operation[] = []; let committed = false;
  return {
    set(reference: Reference, data: DocumentData, options: { merge?: boolean } = {}) { if (committed) throw new Error('This batch was already saved.'); operations.push({ path: reference.path, data: copy(data), ...options }); },
    commit() { if (committed) return Promise.reject(new Error('This batch was already saved.')); committed = true; return commit(operations); },
  };
};
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { void flushPendingSaves().catch(() => undefined); for (const hub of hubs.values()) schedule(hub, true); });
  window.addEventListener('haevn-auth-changing', event => {
    const details = (event as CustomEvent<{ uid?: string; preservePending?: boolean }>).detail;
    const uid = details?.uid;
    const users = uid ? [uid] : [...new Set([...hubs.values()].map(hub => hub.session.uid))];
    for (const user of users) void clearLocalDataForUser(user, { preservePending: details?.preservePending === true }).catch(() => undefined);
  });
}
