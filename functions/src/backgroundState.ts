import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';
import { assertSafeDirectory } from './mediaStorage';

export const WATCHED_COLLECTIONS = ['videos', 'wishes', 'subscriptions'] as const;
export type WatchedCollection = typeof WATCHED_COLLECTIONS[number];
export type ContentData = Record<string, unknown>;
export interface ObservedDocument { version: string; data: ContentData }
export interface ContentEvent {
  id: string;
  path: string;
  type: 'video_created' | 'video_deleted' | 'wish_created' | 'wish_fulfilled' | 'subscription_refreshed';
  before: ContentData;
  after: ContentData;
  attempts?: number;
  retryAt?: number;
}
export interface BackgroundState {
  version: 1;
  collections: Partial<Record<WatchedCollection, Record<string, ObservedDocument>>>;
  pending: ContentEvent[];
  lastMaintenanceAt?: number;
  orphanCursor?: string;
}
export const emptyBackgroundState = (): BackgroundState => ({ version: 1, collections: {}, pending: [] });

export const compactContentData = (data: ContentData): ContentData => {
  const fields = ['contentGeneration', 'title', 'recipientIds', 'importedFrom', 'mediaReference', 'localVideoUrl',
    'status', 'authorId', 'authorName', 'text', 'lastRefreshedAt', 'lastVideosImported', 'name'];
  return Object.fromEntries(fields.flatMap(field => {
    const value = data[field];
    if (value === undefined) return [];
    if (value && typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
      return [[field, (value as { toMillis(): number }).toMillis()]];
    }
    return [[field, value]];
  }));
};

/** Immutable transition: checkpoint and outbox commit together before dispatch. */
export const reconcileContentSnapshot = (
  state: BackgroundState,
  collection: WatchedCollection,
  next: Record<string, ObservedDocument>,
  maxPending = 10_000
): BackgroundState => {
  const previous = state.collections[collection];
  const pending = [...state.pending];
  const add = (documentPath: string, type: ContentEvent['type'], before?: ObservedDocument, after?: ObservedDocument) => {
    const id = createHash('sha256').update(`${documentPath}\0${type}\0${before?.version || ''}\0${after?.version || ''}`).digest('hex');
    if (!pending.some(event => event.id === id)) pending.push({ id, path: documentPath, type, before: before?.data || {}, after: after?.data || {} });
  };
  // Only the first-ever complete snapshot is a baseline. Persisted snapshots
  // survive deployment/restart and detect changes made while the API was down.
  if (previous) {
    for (const [documentPath, document] of Object.entries(next)) {
      const before = previous[documentPath];
      if (!before) {
        if (collection === 'videos') add(documentPath, 'video_created', before, document);
        if (collection === 'wishes') add(documentPath, 'wish_created', before, document);
      } else if (before.version !== document.version) {
        if (collection === 'wishes' && before.data.status !== 'fulfilled' && document.data.status === 'fulfilled') {
          add(documentPath, 'wish_fulfilled', before, document);
        }
        if (collection === 'subscriptions' && before.data.lastRefreshedAt !== document.data.lastRefreshedAt) {
          add(documentPath, 'subscription_refreshed', before, document);
        }
      }
    }
    if (collection === 'videos') {
      for (const [documentPath, document] of Object.entries(previous)) {
        if (!next[documentPath]) add(documentPath, 'video_deleted', document);
      }
    }
  }
  if (pending.length > maxPending) throw new Error('Background outbox limit exceeded; increase capacity before resuming.');
  return { ...state, collections: { ...state.collections, [collection]: next }, pending };
};

export class BackgroundStateStore {
  private readonly filename: string;
  constructor(readonly directory: string) {
    if (!directory || !path.isAbsolute(directory)) throw new Error('BACKGROUND_STATE_DIR must be an absolute persistent directory.');
    this.filename = path.join(directory, 'background.json');
  }
  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await assertSafeDirectory(this.directory);
  }
  async load(): Promise<BackgroundState> {
    await this.initialize();
    let handle;
    try { handle = await open(this.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyBackgroundState(); throw error; }
    try {
      if ((await handle.stat()).size > 32 * 1024 * 1024) throw new Error('Background checkpoint is too large.');
      const state = JSON.parse(await handle.readFile('utf8')) as BackgroundState;
      if (state.version !== 1 || !state.collections || !Array.isArray(state.pending)) throw new Error('Invalid background checkpoint; refusing to discard notification history.');
      return state;
    } finally { await handle.close(); }
  }
  async save(state: BackgroundState): Promise<void> {
    const content = JSON.stringify(state);
    if (Buffer.byteLength(content) > 32 * 1024 * 1024) throw new Error('Background checkpoint exceeds its memory budget.');
    await assertSafeDirectory(this.directory);
    const temporary = path.join(this.directory, `.background-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, this.filename);
  }
}
