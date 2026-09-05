// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { Blob as NodeBlob } from 'node:buffer';
import {
    cacheVideo, getCachedVideoUrl, isVideoCached, removeCachedVideo,
    clearAllMediaCache, getCacheStorageStats, evictCacheIfNeeded,
    CACHE_TTL_MS, MAX_CACHE_BYTES, MAX_CACHE_VIDEOS, CachedVideoEntry,
} from '../services/mediaCacheService';

const database = () => new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('haevn_media_cache_db', 2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

const seed = async (entries: CachedVideoEntry[]) => {
    const db = await database();
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('cached_videos', 'readwrite');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
        entries.forEach(entry => tx.objectStore('cached_videos').put(entry));
    });
};

const read = async (key: string): Promise<CachedVideoEntry | undefined> => {
    const db = await database();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('cached_videos', 'readonly');
        const request = tx.objectStore('cached_videos').get(key);
        tx.oncomplete = () => { db.close(); resolve(request.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
    });
};

const entry = (videoId: string, overrides: Partial<CachedVideoEntry> = {}): CachedVideoEntry => {
    const accessScope = overrides.accessScope || 'family:child';
    return {
        accessScope, videoId, cacheKey: `${accessScope}\0${videoId}`,
        title: videoId, blob: new Blob(['cached']), mimeType: 'video/mp4',
        sizeBytes: 10, cachedAt: Date.now(), lastAccessedAt: Date.now(), ...overrides,
    };
};

const mockDownload = (blob = new Blob(['video'], { type: 'video/mp4' })) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, blob: async () => blob }));
    return blob;
};

describe('media cache transactions and storage boundaries', () => {
    beforeEach(async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        // Node structuredClone preserves native blobs; jsdom blobs do not model IDB cloning.
        vi.stubGlobal('Blob', NodeBlob);
        URL.createObjectURL = vi.fn().mockReturnValue('blob:cached-video');
        await clearAllMediaCache();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('reports empty storage and persists scoped video data before reporting success', async () => {
        expect(await getCacheStorageStats()).toEqual({ totalBytes: 0, totalVideos: 0, formattedSize: '0 MB', usagePercent: 0 });
        const blob = mockDownload();
        expect(await cacheVideo('family:child', 'video', '/media/video', 'Video')).toBe('blob:cached-video');
        expect(await isVideoCached('family:child', 'video')).toBe(true);
        expect(await isVideoCached('other:child', 'video')).toBe(false);
        expect((await getCacheStorageStats()).totalBytes).toBe(blob.size);
        await removeCachedVideo('family:child', 'video');
        expect(await isVideoCached('family:child', 'video')).toBe(false);
    });

    it('clears all cache entries across member scopes', async () => {
        await seed([entry('a'), entry('b', { accessScope: 'another:child' })]);
        await clearAllMediaCache();
        expect((await getCacheStorageStats()).totalVideos).toBe(0);
    });

    it('does not extend the seven-day retention when reading a cached video', async () => {
        const now = 2_000_000_000_000;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        const saved = entry('ttl', { cachedAt: now - CACHE_TTL_MS + 1, lastAccessedAt: now - 2 });
        await seed([saved]);
        expect(await getCachedVideoUrl(saved.accessScope, saved.videoId)).toBe('blob:cached-video');
        expect(await read(saved.cacheKey)).toMatchObject({ cachedAt: saved.cachedAt, lastAccessedAt: now });
        clock.mockReturnValue(now + 1);
        expect(await isVideoCached(saved.accessScope, saved.videoId)).toBe(false);
        expect(await read(saved.cacheKey)).toBeUndefined();
    });

    it('deletes expired entries on read and when computing scoped stats', async () => {
        const now = Date.now();
        const expired = entry('expired', { cachedAt: now - CACHE_TTL_MS });
        await seed([expired, entry('active'), entry('other', { accessScope: 'other' })]);
        expect(await getCachedVideoUrl(expired.accessScope, expired.videoId)).toBeNull();
        await seed([expired]);
        expect((await getCacheStorageStats('family:child')).totalVideos).toBe(1);
        expect(await read(expired.cacheKey)).toBeUndefined();
    });

    it('rejects an oversized Content-Length before consuming the body', async () => {
        const body = vi.fn();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, headers: { get: () => String(MAX_CACHE_BYTES + 1) }, blob: body }));
        await expect(cacheVideo('family:child', 'huge', '/media/huge', 'Huge')).rejects.toThrow(/too large/i);
        expect(body).not.toHaveBeenCalled();
    });

    it('enforces the byte limit even when Content-Length is missing', async () => {
        mockDownload({ size: MAX_CACHE_BYTES + 1, type: 'video/mp4' } as Blob);
        await expect(cacheVideo('family:child', 'huge', '/media/huge', 'Huge')).rejects.toThrow(/too large/i);
        expect((await getCacheStorageStats()).totalVideos).toBe(0);
    });

    it('evicts exact scoped keys using LRU ordering', async () => {
        const now = Date.now();
        const expired = entry('same', { accessScope: 'scope-a', cachedAt: now - CACHE_TTL_MS });
        const oldest = entry('same', { accessScope: 'scope-b', lastAccessedAt: now - 100 });
        await seed([expired, oldest, ...Array.from({ length: MAX_CACHE_VIDEOS }, (_, index) => entry(`new-${index}`))]);
        await evictCacheIfNeeded();
        expect(await read(expired.cacheKey)).toBeUndefined();
        expect(await read(oldest.cacheKey)).toBeUndefined();
        expect((await getCacheStorageStats()).totalVideos).toBe(MAX_CACHE_VIDEOS);
    });

    it('keeps concurrent downloads within the global video quota', async () => {
        await seed(Array.from({ length: MAX_CACHE_VIDEOS }, (_, index) => entry(`old-${index}`, { lastAccessedAt: Date.now() - 100 })));
        mockDownload();
        await Promise.all([
            cacheVideo('family:child', 'incoming-a', '/media/a', 'A'),
            cacheVideo('family:child', 'incoming-b', '/media/b', 'B'),
        ]);
        expect((await getCacheStorageStats()).totalVideos).toBe(MAX_CACHE_VIDEOS);
        expect(await isVideoCached('family:child', 'incoming-a')).toBe(true);
        expect(await isVideoCached('family:child', 'incoming-b')).toBe(true);
    });

    it('does not repopulate the cache when a download completes after sign-out or clear', async () => {
        let finish!: (value: Blob) => void;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: () => new Promise<Blob>(resolve => { finish = resolve; }) }));
        const downloading = cacheVideo('family:child', 'late', '/media/late', 'Late');
        await Promise.resolve();
        await clearAllMediaCache();
        const rejected = expect(downloading).rejects.toThrow(/cache was cleared/i);
        finish(new Blob(['video']));
        await rejected;
        expect((await getCacheStorageStats()).totalVideos).toBe(0);
    });

    it('does not restore a deleted video from a pending download', async () => {
        let finish!: (value: Blob) => void;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: () => new Promise<Blob>(resolve => { finish = resolve; }) }));
        const downloading = cacheVideo('family:child', 'late', '/media/late', 'Late');
        await Promise.resolve();
        await removeCachedVideo('family:child', 'late');
        const rejected = expect(downloading).rejects.toThrow(/cache was cleared/i);
        finish(new Blob(['video']));
        await rejected;
        expect(await isVideoCached('family:child', 'late')).toBe(false);
    });

    it('rejects a write that aborts after the put request reports success', async () => {
        mockDownload();
        const originalPut = IDBObjectStore.prototype.put;
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
            const request = originalPut.apply(this, args);
            request.addEventListener('success', () => this.transaction.abort());
            return request;
        });
        await expect(cacheVideo('family:child', 'aborted', '/media/aborted', 'Aborted')).rejects.toThrow(/canceled/i);
        expect(URL.createObjectURL).not.toHaveBeenCalled();
        expect(await read('family:child\0aborted')).toBeUndefined();
    });
});
