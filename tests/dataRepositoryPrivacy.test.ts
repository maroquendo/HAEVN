// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Family, User, Video, AppData } from '../types';
import { ReactionType } from '../types';

const mocks = vi.hoisted(() => ({
  writes: vi.fn(), commit: vi.fn(), listeners: new Map<string, (snapshot: unknown) => void>(),
}));
vi.mock('../services/firebase', () => ({ db: {} }));
vi.mock('../services/localStore', () => ({
  db: {},
  doc: (_db: unknown, ...parts: string[]) => parts.join('/'),
  collection: (_db: unknown, ...parts: string[]) => parts.join('/'),
  where: vi.fn(), query: (path: string) => path, serverTimestamp: () => 'server-time',
  setDoc: vi.fn(), updateDoc: vi.fn(), arrayUnion: (...values: unknown[]) => ({ union: values }),
  writeBatch: () => ({ set: mocks.writes, commit: mocks.commit }),
  onSnapshot: (path: string, fn: (snapshot: unknown) => void) => { mocks.listeners.set(path, fn); return () => mocks.listeners.delete(path); },
}));
import { saveVideo, subscribeToNormalizedData } from '../services/dataRepository';

const parent: User = { id: 'parent', role: 'parent', name: 'Parent', avatarUrl: '', status: 'active' };
const child: User = { id: 'child', role: 'child', name: 'Child', avatarUrl: '', status: 'active' };
const family: Family = { id: 'family', name: 'Family', ownerId: parent.id, avatarUrl: '', members: [parent, child], schemaVersion: 2, contentGeneration: 2 };
const video: Video = { id: 'video', title: 'Lesson', url: 'https://youtu.be/dQw4w9WgXcQ', summary: '', sender: parent, recipients: [child], status: 'unseen', watchDuration: 0, totalDuration: 20, platform: 'youtube', contentGeneration: 2, comments: [{ id: 'note', author: parent, text: 'Private note', timestamp: 'today' }], reactions: { [ReactionType.LOVE]: 0, [ReactionType.DISLIKE]: 0 } };
const snapshot = (id: string, record: unknown) => ({ docs: [{ id, data: () => record }] });
beforeEach(() => { vi.clearAllMocks(); mocks.listeners.clear(); mocks.commit.mockResolvedValue(undefined); });

describe('private adult notes repository', () => {
  it('atomically moves notes out of recipient-readable video writes', async () => {
    await saveVideo(family.id, video, 2);
    expect(mocks.writes).toHaveBeenCalledWith('families/family/videos/video', expect.objectContaining({ comments: [], contentGeneration: 2 }), { merge: true });
    expect(mocks.writes).toHaveBeenCalledWith('families/family/videoNotes/video', expect.objectContaining({ comments: { union: video.comments }, contentGeneration: 2 }), { merge: true });
    expect(mocks.commit).toHaveBeenCalledOnce();
  });
  it('never subscribes children to adult notes or hydrates embedded legacy notes', () => {
    const updates: AppData[] = [];
    subscribeToNormalizedData(family, child, value => updates.push(value));
    expect(mocks.listeners.has('families/family/videoNotes')).toBe(false);
    mocks.listeners.get('families/family/videos')!(snapshot(video.id, video));
    expect(updates.at(-1)?.videos[0].comments).toEqual([]);
  });
  it('hydrates parent notes only from the matching content generation', () => {
    const updates: AppData[] = [];
    subscribeToNormalizedData(family, parent, value => updates.push(value));
    mocks.listeners.get('families/family/videos')!(snapshot(video.id, video));
    mocks.listeners.get('families/family/videoNotes')!(snapshot(video.id, { comments: video.comments, contentGeneration: 1 }));
    expect(updates.at(-1)?.videos[0].comments).toEqual([]);
    mocks.listeners.get('families/family/videoNotes')!(snapshot(video.id, { comments: video.comments, contentGeneration: 2 }));
    expect(updates.at(-1)?.videos[0].comments).toEqual(video.comments);
  });
});
