import { constants } from 'node:fs';
import { lstat, open, opendir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { adminStorage } from './admin';

const FAMILY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const FILENAME = /^[A-Za-z0-9_-]{1,160}\.mp4$/;
export interface MediaMetadata { contentGeneration: number | null; generation: string; modifiedAt: number }
export interface FamilyMediaObject {
  name: string;
  metadata(): Promise<MediaMetadata>;
  delete(generation?: string): Promise<void>;
}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Fail closed if the mount or any component is a symlink/junction. */
export const assertSafeDirectory = async (directory: string): Promise<void> => {
  const resolved = path.resolve(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Media directory must not contain links.');
  }
};

const safeRegularFile = async (filename: string): Promise<void> => {
  const stat = await lstat(filename);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Media path is not a regular file.');
};

export class LocalMediaStorage {
  readonly root: string;
  constructor(root: string) {
    if (!root || !path.isAbsolute(root)) throw new Error('MEDIA_LOCAL_DIR must be an absolute persistent directory.');
    this.root = path.resolve(root);
  }

  object(familyId: string, filename: string): FamilyMediaObject {
    if (!FAMILY_ID.test(familyId) || !FILENAME.test(filename)) throw new Error('Invalid media reference.');
    const directory = path.join(this.root, familyId);
    const mediaPath = path.join(directory, filename);
    const metadataPath = `${mediaPath}.json`;
    const metadata = async (): Promise<MediaMetadata> => {
      await assertSafeDirectory(directory);
      await safeRegularFile(mediaPath);
      await safeRegularFile(metadataPath);
      // O_NOFOLLOW closes the final-component race on the Linux deployment.
      const handle = await open(metadataPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid media metadata.');
        const record = JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>;
        if (!Number.isSafeInteger(record.contentGeneration) || Number(record.contentGeneration) < 0
          || typeof record.generation !== 'string' || !/^[a-f0-9]{32}$/.test(record.generation)) {
          throw new Error('Invalid media generation metadata.');
        }
        return { contentGeneration: Number(record.contentGeneration), generation: record.generation, modifiedAt: stat.mtimeMs };
      } finally { await handle.close(); }
    };
    return {
      name: `families/${familyId}/media/${filename}`,
      metadata,
      delete: async expectedGeneration => {
        try {
          const current = await metadata();
          if (expectedGeneration !== undefined && current.generation !== expectedGeneration) return;
          // Writers use globally unique immutable names; a new upload can never
          // replace this path between its generation check and unlink.
          await unlink(mediaPath).catch(error => { if (!missing(error)) throw error; });
          await unlink(metadataPath).catch(error => { if (!missing(error)) throw error; });
        } catch (error) { if (!missing(error)) throw error; }
      },
    };
  }

  async list(familyId: string, limit: number): Promise<FamilyMediaObject[]> {
    if (!FAMILY_ID.test(familyId)) throw new Error('Invalid media family.');
    const directory = path.join(this.root, familyId);
    try { await assertSafeDirectory(directory); } catch (error) { if (missing(error)) return []; throw error; }
    const files: FamilyMediaObject[] = [];
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (!FILENAME.test(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) throw new Error('Unsafe media file.');
      files.push(this.object(familyId, entry.name));
      if (files.length >= limit) break;
    }
    return files;
  }
}

export const localMediaStorage = (): LocalMediaStorage | undefined => {
  const backend = process.env.MEDIA_STORAGE_BACKEND || 'gcs';
  if (backend === 'gcs') return undefined;
  if (backend !== 'local') throw new Error('MEDIA_STORAGE_BACKEND must be gcs or local.');
  return new LocalMediaStorage(process.env.MEDIA_LOCAL_DIR || '');
};

export const familyMediaObject = (familyId: string, filename: string): FamilyMediaObject => {
  if (!FAMILY_ID.test(familyId) || !FILENAME.test(filename)) throw new Error('Invalid media reference.');
  const local = localMediaStorage();
  if (local) return local.object(familyId, filename);
  const file = adminStorage.bucket().file(`families/${familyId}/media/${filename}`);
  return {
    name: file.name,
    metadata: async () => {
      const [metadata] = await file.getMetadata();
      const marker = metadata.metadata?.contentGeneration;
      const contentGeneration = marker === undefined ? 0
        : typeof marker === 'string' && /^\d+$/.test(marker) && Number.isSafeInteger(Number(marker)) ? Number(marker) : null;
      return { contentGeneration, generation: String(metadata.generation || ''), modifiedAt: Date.parse(metadata.updated || '') };
    },
    delete: async generation => {
      const value = generation === undefined ? undefined : Number(generation);
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) return;
      try { await file.delete({ ignoreNotFound: true, ...(value === undefined ? {} : { ifGenerationMatch: value }) }); }
      catch (error) { if (![404, 412].includes(Number((error as { code?: unknown }).code))) throw error; }
    },
  };
};

export const listFamilyMediaObjects = async (familyId: string, limit: number): Promise<FamilyMediaObject[]> => {
  if (!FAMILY_ID.test(familyId)) throw new Error('Invalid media family.');
  const local = localMediaStorage();
  if (local) return local.list(familyId, limit);
  const [files] = await adminStorage.bucket().getFiles({ prefix: `families/${familyId}/media/`, maxResults: limit, autoPaginate: false });
  return files.map(file => familyMediaObject(familyId, path.posix.basename(file.name)));
};

export const deleteFamilyMediaBeforeGeneration = async (familyId: string, generation: number): Promise<void> => {
  // The reset barrier prevents old writers from committing. Conditional deletes
  // also protect a newer generation if a worker's lease expires during cleanup.
  const files = await listFamilyMediaObjects(familyId, 2001);
  if (files.length > 2000) throw new Error('Family media cleanup exceeds the bounded object limit.');
  for (const file of files) {
    try {
      const metadata = await file.metadata();
      if (metadata.contentGeneration !== null && metadata.contentGeneration < generation) await file.delete(metadata.generation);
    } catch (error) { if (!missing(error) && Number((error as { code?: unknown }).code) !== 404) throw error; }
  }
};
