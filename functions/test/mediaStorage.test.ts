import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteFamilyMediaBeforeGeneration, LocalMediaStorage } from '../src/mediaStorage';

describe('persistent private media storage', () => {
  let root: string;
  let storage: LocalMediaStorage;
  const generation = 'a'.repeat(32);
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'haevn-media-test-'));
    storage = new LocalMediaStorage(root);
    await mkdir(path.join(root, 'family_1'));
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  const create = async (filename: string, contentGeneration = 0) => {
    await writeFile(path.join(root, 'family_1', `${filename}.json`), JSON.stringify({ contentGeneration, generation, size: 5 }));
    await writeFile(path.join(root, 'family_1', filename), 'video');
  };

  it('maps the shared sidecar contract and conditionally deletes both objects', async () => {
    await create('video_g1_unique.mp4', 1);
    const media = storage.object('family_1', 'video_g1_unique.mp4');
    expect(await media.metadata()).toMatchObject({ contentGeneration: 1, generation });
    await media.delete('b'.repeat(32));
    expect(await readFile(path.join(root, 'family_1', 'video_g1_unique.mp4'), 'utf8')).toBe('video');
    await media.delete(generation);
    await expect(media.metadata()).rejects.toMatchObject({ code: 'ENOENT' });
    await media.delete(generation);
    expect(await storage.list('family_1', 10)).toEqual([]);
  });

  it('deletes only older media when a delayed reset sees a newer generation', async () => {
    await create('old_g0.mp4', 0);
    await create('current_g2.mp4', 2);
    vi.stubEnv('MEDIA_STORAGE_BACKEND', 'local');
    vi.stubEnv('MEDIA_LOCAL_DIR', root);
    await deleteFamilyMediaBeforeGeneration('family_1', 2);
    expect((await storage.list('family_1', 10)).map(file => file.name)).toEqual(['families/family_1/media/current_g2.mp4']);
  });

  it('rejects traversal, unsafe filenames, symlink/junction families, and invalid metadata', async () => {
    expect(() => storage.object('../outside', 'video.mp4')).toThrow('Invalid media');
    expect(() => storage.object('family_1', '../video.mp4')).toThrow('Invalid media');
    await symlink(path.join(root, 'family_1'), path.join(root, 'linked_family'), 'junction');
    await expect(storage.list('linked_family', 10)).rejects.toThrow('links');
    await create('video.mp4');
    await writeFile(path.join(root, 'family_1', 'video.mp4.json'), JSON.stringify({ contentGeneration: -1, generation }));
    await expect(storage.object('family_1', 'video.mp4').delete()).rejects.toThrow('generation');
    expect(await readFile(path.join(root, 'family_1', 'video.mp4'), 'utf8')).toBe('video');
  });

  it('ignores staging files and missing families and bounds listings', async () => {
    await create('one.mp4'); await create('two.mp4');
    await writeFile(path.join(root, 'family_1', '.partial.mp4'), 'partial');
    expect(await storage.list('family_1', 1)).toHaveLength(1);
    expect(await storage.list('not_created', 10)).toEqual([]);
  });
});
