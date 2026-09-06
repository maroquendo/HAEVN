import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackgroundStateStore, emptyBackgroundState, reconcileContentSnapshot,
  type ObservedDocument,
} from '../src/backgroundState';

const document = (version: string, data: Record<string, unknown> = {}): ObservedDocument => ({ version, data });
const videoPath = 'families/family_1/videos/video_1';

describe('durable background content reconciliation', () => {
  const roots: string[] = [];
  afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
  it('baselines historical content and does not replay it after a restart', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'haevn-background-test-')); roots.push(root);
    const store = new BackgroundStateStore(root);
    const snapshot = { [videoPath]: document('1', { contentGeneration: 0, title: 'Old video' }) };
    const baseline = reconcileContentSnapshot(await store.load(), 'videos', snapshot);
    expect(baseline.pending).toEqual([]);
    await store.save(baseline);
    const restarted = reconcileContentSnapshot(await new BackgroundStateStore(root).load(), 'videos', snapshot);
    expect(restarted.pending).toEqual([]);
  });

  it('persists a new event before delivery, deduplicates retry snapshots, and detects offline deletes', async () => {
    const baseline = reconcileContentSnapshot(emptyBackgroundState(), 'videos', {});
    const snapshot = { [videoPath]: document('2', { contentGeneration: 3, mediaReference: 'family_1/unique.mp4' }) };
    const pending = reconcileContentSnapshot(baseline, 'videos', snapshot);
    expect(pending.pending).toHaveLength(1);
    expect(reconcileContentSnapshot(pending, 'videos', snapshot).pending).toEqual(pending.pending);
    // Delivery acknowledgement persists with the current checkpoint. Restart
    // cannot turn unchanged documents back into notifications.
    const delivered = { ...pending, pending: [] };
    expect(reconcileContentSnapshot(delivered, 'videos', snapshot).pending).toEqual([]);
    const deletedWhileStopped = reconcileContentSnapshot(delivered, 'videos', {});
    expect(deletedWhileStopped.pending).toMatchObject([{ type: 'video_deleted', before: { contentGeneration: 3, mediaReference: 'family_1/unique.mp4' } }]);
  });

  it('detects wish fulfillment and subscription refresh, ignoring unrelated versions', () => {
    const wish = 'families/family_1/wishes/wish_1';
    const sub = 'families/family_1/subscriptions/sub_1';
    let state = reconcileContentSnapshot(emptyBackgroundState(), 'wishes', { [wish]: document('1', { status: 'pending' }) });
    state = reconcileContentSnapshot(state, 'wishes', { [wish]: document('2', { status: 'fulfilled', contentGeneration: 4 }) });
    expect(state.pending[0]).toMatchObject({ type: 'wish_fulfilled', after: { contentGeneration: 4 } });
    state = reconcileContentSnapshot(state, 'subscriptions', { [sub]: document('1', { lastRefreshedAt: 1000 }) });
    state = reconcileContentSnapshot(state, 'subscriptions', { [sub]: document('2', { lastRefreshedAt: 1000 }) });
    expect(state.pending).toHaveLength(1);
    state = reconcileContentSnapshot(state, 'subscriptions', { [sub]: document('3', { lastRefreshedAt: 2000, lastVideosImported: 1 }) });
    expect(state.pending[1]).toMatchObject({ type: 'subscription_refreshed' });
  });

  it('does not corrupt a checkpoint on overflow or silently rebaseline corrupt history', async () => {
    const baseline = reconcileContentSnapshot(emptyBackgroundState(), 'videos', {});
    expect(() => reconcileContentSnapshot(baseline, 'videos', { [videoPath]: document('1') }, 0)).toThrow('limit');
    expect(baseline.pending).toEqual([]);
    expect(baseline.collections.videos).toEqual({});
    const root = await mkdtemp(path.join(os.tmpdir(), 'haevn-background-test-')); roots.push(root);
    await writeFile(path.join(root, 'background.json'), '{broken');
    await expect(new BackgroundStateStore(root).load()).rejects.toThrow();
  });
});
