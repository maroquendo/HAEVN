/** Scoped, bounded offline video storage for Safari, Android, and desktop. */
const DB_NAME = 'haevn_media_cache_db';
const DB_VERSION = 2;
const STORE_NAME = 'cached_videos';

export const MAX_CACHE_BYTES = 500 * 1024 * 1024;
export const MAX_CACHE_VIDEOS = 15;
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedVideoEntry {
    cacheKey: string;
    accessScope: string;
    videoId: string;
    title: string;
    blob: Blob;
    mimeType: string;
    sizeBytes: number;
    cachedAt: number;
    lastAccessedAt: number;
}

export interface CacheStats {
    totalBytes: number;
    totalVideos: number;
    formattedSize: string;
    usagePercent: number;
}

let cacheEpoch = 0;
const removedKeyVersions = new Map<string, number>();
const cacheKeyFor = (accessScope: string, videoId: string): string => `${accessScope}\0${videoId}`;
const isExpired = (entry: CachedVideoEntry, now = Date.now()): boolean =>
    !Number.isFinite(entry.cachedAt) || now - entry.cachedAt >= CACHE_TTL_MS;

const openDatabase = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
        reject(new Error('Offline storage is not available in this browser.'));
        return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let settled = false;
    const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        reject(error);
    };
    // An old Safari tab or denied storage must not indefinitely block streaming.
    const timeout = window.setTimeout(() => fail(new Error('Offline storage did not open.')), 5_000);
    request.onblocked = () => fail(new Error('Close older HAEVN tabs to update offline storage.'));
    request.onerror = () => fail(request.error);
    request.onupgradeneeded = event => {
        const db = request.result;
        if ((event as IDBVersionChangeEvent).oldVersion < 2 && db.objectStoreNames.contains(STORE_NAME)) {
            db.deleteObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' });
            store.createIndex('accessScope', 'accessScope');
            store.createIndex('lastAccessedAt', 'lastAccessedAt');
            store.createIndex('cachedAt', 'cachedAt');
        }
    };
    request.onsuccess = () => {
        if (settled) { request.result.close(); return; }
        settled = true;
        window.clearTimeout(timeout);
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
    };
});

/** A request succeeding is not a committed write: quota errors can still abort. */
const transact = async <T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore, result: (value: T) => void) => void
): Promise<T> => {
    const db = await openDatabase();
    return new Promise<T>((resolve, reject) => {
        let value: T;
        let tx: IDBTransaction | undefined;
        try {
            tx = db.transaction(STORE_NAME, mode);
            tx.oncomplete = () => { db.close(); resolve(value); };
            tx.onabort = () => { db.close(); reject(tx?.error || new Error('Offline storage write was canceled.')); };
            action(tx.objectStore(STORE_NAME), result => { value = result; });
        } catch (error) {
            try { tx?.abort(); } catch { /* already finished */ }
            db.close();
            reject(error);
        }
    });
};

const formatBytes = (bytes: number): string => {
    if (bytes === 0) return '0 MB';
    const mb = bytes / (1024 * 1024);
    return mb < 1 ? `${(bytes / 1024).toFixed(1)} KB` : `${mb.toFixed(1)} MB`;
};
const oversizedMediaError = (bytes: number): Error => new Error(
    `Video is too large to cache (${formatBytes(bytes)}; maximum ${formatBytes(MAX_CACHE_BYTES)}).`
);

/** Eviction and the incoming put share one transaction, including across tabs. */
const evictEntries = (
    store: IDBObjectStore, entries: CachedVideoEntry[], incomingBytes: number, incomingKey?: string
) => {
    const now = Date.now();
    const remaining = entries.filter(entry => {
        if (isExpired(entry, now)) { store.delete(entry.cacheKey); return false; }
        return entry.cacheKey !== incomingKey;
    }).sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    let bytes = remaining.reduce((sum, entry) => sum + entry.sizeBytes, 0) + incomingBytes;
    let count = remaining.length + (incomingKey || incomingBytes > 0 ? 1 : 0);
    while (remaining.length && (bytes > MAX_CACHE_BYTES || count > MAX_CACHE_VIDEOS)) {
        const entry = remaining.shift()!;
        store.delete(entry.cacheKey);
        bytes -= entry.sizeBytes;
        count -= 1;
    }
};

export const cacheVideo = async (
    accessScope: string, videoId: string, streamUrl: string, title: string
): Promise<string> => {
    const cacheKey = cacheKeyFor(accessScope, videoId);
    const epoch = cacheEpoch;
    const keyVersion = removedKeyVersions.get(cacheKey) || 0;
    const isInvalidated = () => epoch !== cacheEpoch || keyVersion !== (removedKeyVersions.get(cacheKey) || 0);
    const response = await fetch(streamUrl, {
        mode: 'cors', headers: { Accept: 'video/mp4,video/*;q=0.9,*/*;q=0.8' },
    });
    if (!response.ok) throw new Error(`Failed to fetch video stream: HTTP ${response.status}`);
    const contentLength = Number(response.headers?.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_CACHE_BYTES) {
        await response.body?.cancel();
        throw oversizedMediaError(contentLength);
    }
    const blob = await response.blob();
    if (blob.size > MAX_CACHE_BYTES) throw oversizedMediaError(blob.size);
    if (isInvalidated()) throw new Error('Offline download canceled because the cache was cleared.');
    const now = Date.now();
    const entry: CachedVideoEntry = {
        cacheKey, accessScope, videoId, title, blob,
        mimeType: blob.type || 'video/mp4', sizeBytes: blob.size,
        cachedAt: now, lastAccessedAt: now,
    };
    await transact<void>('readwrite', store => {
        if (isInvalidated()) throw new Error('Offline download canceled because the cache was cleared.');
        const request = store.getAll();
        request.onsuccess = () => {
            if (isInvalidated()) { store.transaction.abort(); return; }
            evictEntries(store, request.result, entry.sizeBytes, cacheKey);
            store.put(entry);
        };
    });
    return URL.createObjectURL(blob);
};

export const getCachedVideoUrl = async (accessScope: string, videoId: string): Promise<string | null> => {
    const epoch = cacheEpoch;
    const cacheKey = cacheKeyFor(accessScope, videoId);
    const keyVersion = removedKeyVersions.get(cacheKey) || 0;
    try {
        const entry = await transact<CachedVideoEntry | null>('readwrite', (store, result) => {
            const request = store.get(cacheKey);
            request.onsuccess = () => {
                const cached = request.result as CachedVideoEntry | undefined;
                if (!cached || isExpired(cached)) {
                    if (cached) store.delete(cacheKey);
                    result(null);
                    return;
                }
                cached.lastAccessedAt = Date.now();
                store.put(cached);
                result(cached);
            };
        });
        if (epoch !== cacheEpoch || keyVersion !== (removedKeyVersions.get(cacheKey) || 0)) return null;
        return entry?.blob ? URL.createObjectURL(entry.blob) : null;
    } catch { return null; }
};

export const isVideoCached = async (accessScope: string, videoId: string): Promise<boolean> => {
    try {
        return await transact<boolean>('readwrite', (store, result) => {
            const key = cacheKeyFor(accessScope, videoId);
            const request = store.get(key);
            request.onsuccess = () => {
                const entry = request.result as CachedVideoEntry | undefined;
                if (entry && isExpired(entry)) { store.delete(key); result(false); }
                else result(Boolean(entry));
            };
        });
    } catch { return false; }
};

export const removeCachedVideo = async (accessScope: string, videoId: string): Promise<void> => {
    const key = cacheKeyFor(accessScope, videoId);
    removedKeyVersions.set(key, (removedKeyVersions.get(key) || 0) + 1);
    try { await transact<void>('readwrite', store => { store.delete(key); }); }
    catch (error) { console.warn('[MediaCache] Could not remove cached video.', error); }
};

export const clearAllMediaCache = async (): Promise<void> => {
    // Cancel downloads that started before sign-out, deletion, reset, or clear.
    cacheEpoch += 1;
    removedKeyVersions.clear();
    await transact<void>('readwrite', store => { store.clear(); });
};

export const getCacheStorageStats = async (accessScope?: string): Promise<CacheStats> => {
    try {
        const entries = await transact<CachedVideoEntry[]>('readwrite', (store, result) => {
            const request = store.getAll();
            request.onsuccess = () => {
                const now = Date.now();
                result((request.result as CachedVideoEntry[]).filter(entry => {
                    if (isExpired(entry, now)) { store.delete(entry.cacheKey); return false; }
                    return !accessScope || entry.accessScope === accessScope;
                }));
            };
        });
        const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
        return {
            totalBytes, totalVideos: entries.length, formattedSize: formatBytes(totalBytes),
            usagePercent: Math.min(100, Math.round(totalBytes / MAX_CACHE_BYTES * 100)),
        };
    } catch {
        return { totalBytes: 0, totalVideos: 0, formattedSize: '0 MB', usagePercent: 0 };
    }
};

export const evictCacheIfNeeded = async (incomingBytes = 0, incomingCacheKey?: string): Promise<void> => {
    if (!Number.isFinite(incomingBytes) || incomingBytes < 0 || incomingBytes > MAX_CACHE_BYTES) {
        throw oversizedMediaError(incomingBytes);
    }
    await transact<void>('readwrite', store => {
        const request = store.getAll();
        request.onsuccess = () => evictEntries(store, request.result, incomingBytes, incomingCacheKey);
    });
};
