import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, writeBatch } from 'firebase/firestore';

// This suite cannot contact production. Run through Firebase emulators:exec.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore access boundaries', () => {
  let env: RulesTestEnvironment;
  const familyId = 'family-rules-test';
  const path = (suffix = '') => `families/${familyId}${suffix ? `/${suffix}` : ''}`;
  const video = (recipientIds = ['child-a'], senderId = 'adult') => ({
    id: 'video-a', contentGeneration: 2, senderId, sender: { id: senderId }, recipientIds, comments: [],
  });
  const adult = () => env.authenticatedContext('adult').firestore();
  const owner = () => env.authenticatedContext('owner').firestore();
  const child = (credentialVersion = 1) => env.authenticatedContext('auth-child-a', {
    role: 'child', familyId, childId: 'child-a', credentialVersion,
  }).firestore();

  beforeAll(async () => {
    const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':');
    env = await initializeTestEnvironment({
      projectId: 'demo-haevn-rules',
      firestore: { host, port: Number(port), rules: await readFile('../firestore.rules', 'utf8') },
    });
  }, 30_000);
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, path()), {
        ownerId: 'owner', contentGeneration: 2, contentResetInProgress: false,
        sharingRules: { adult: ['child-a'] },
        migrations: { v1ToV2: { completed: true, credentialsScrubbed: true } },
      });
      for (const id of ['owner', 'adult']) await setDoc(doc(db, path(`members/${id}`)), { role: 'parent', status: 'active' });
      for (const id of ['child-a', 'child-b']) await setDoc(doc(db, path(`members/${id}`)), { role: 'child', status: 'active', credentialVersion: 1 });
      await setDoc(doc(db, path('videos/video-a')), video());
      await setDoc(doc(db, path('videoNotes/video-a')), { contentGeneration: 2, comments: [{ text: 'Private parent note' }] });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it('lets only the assigned live child read a video, never family notes', async () => {
    await assertSucceeds(getDoc(doc(child(), path('videos/video-a'))));
    await assertFails(getDoc(doc(child(0), path('videos/video-a'))));
    await assertFails(getDoc(doc(child(), path('videoNotes/video-a'))));
    await assertFails(getDoc(doc(child(), path())));
    await assertSucceeds(getDoc(doc(owner(), path('videoNotes/video-a'))));
  });
  it('does not allow a child to comment, alter recipients, or create their own profile', async () => {
    await assertFails(updateDoc(doc(child(), path('videos/video-a')), { comments: [{ text: 'comment' }] }));
    await assertFails(updateDoc(doc(child(), path('videos/video-a')), { recipientIds: ['child-a', 'child-b'] }));
    await assertFails(setDoc(doc(child(), path('members/new-child')), { role: 'child', status: 'active' }));
  });
  it('allows permitted shares while blocking sender impersonation and forbidden recipients', async () => {
    await assertSucceeds(setDoc(doc(adult(), path('videos/allowed')), video()));
    await assertFails(setDoc(doc(adult(), path('videos/forbidden')), video(['child-b'])));
    await assertFails(setDoc(doc(adult(), path('videos/impersonated')), video(['child-b'], 'owner')));
    await assertSucceeds(setDoc(doc(owner(), path('videos/owner-share')), video(['child-b'], 'owner')));
    await assertFails(updateDoc(doc(adult(), path('videos/video-a')), { recipientIds: ['child-b'] }));
    await assertFails(updateDoc(doc(adult(), path('videos/owner-share')), { url: 'https://youtu.be/dQw4w9WgXcQ' }));
  });
  it('allows only the owner to change sharing permissions, including explicit deny-all', async () => {
    await assertFails(updateDoc(doc(adult(), path()), { sharingRules: {} }));
    await assertSucceeds(updateDoc(doc(owner(), path()), { sharingRules: { adult: [] } }));
    await assertFails(setDoc(doc(adult(), path('videos/blocked')), video()));
  });
  it('blocks old offline writes and every content write during a reset', async () => {
    await assertFails(setDoc(doc(adult(), path('videos/stale')), { ...video(), contentGeneration: 1 }));
    await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(), path()), { contentResetInProgress: true }));
    await assertFails(setDoc(doc(adult(), path('videos/reset')), video()));
    await assertFails(setDoc(doc(owner(), path('videoNotes/video-a')), { comments: [], contentGeneration: 2 }));
  });
  it('keeps notes out of the child-readable video and checks subscription creator scope', async () => {
    await assertFails(setDoc(doc(owner(), path('videos/notes-leak')), { ...video([], 'owner'), comments: [{ text: 'private' }] }));
    await assertSucceeds(setDoc(doc(adult(), path('subscriptions/allowed')), { contentGeneration: 2, createdBy: 'adult', recipientIds: ['child-a'] }));
    await assertFails(setDoc(doc(adult(), path('subscriptions/bypass')), { contentGeneration: 2, createdBy: 'owner', recipientIds: ['child-b'] }));
    await assertFails(setDoc(doc(adult(), path('subscriptions/forbidden')), { contentGeneration: 2, createdBy: 'adult', recipientIds: ['child-b'] }));
  });
  it('permits the new-video plus private-notes batch used by the parent app', async () => {
    const db = adult();
    const batch = writeBatch(db);
    batch.set(doc(db, path('videos/new-video')), { ...video(), id: 'new-video' });
    batch.set(doc(db, path('videoNotes/new-video')), { contentGeneration: 2, comments: [{ id: 'note-1', text: 'Only adults' }] });
    await assertSucceeds(batch.commit());
    await assertFails(getDoc(doc(child(), path('videoNotes/new-video'))));
  });
  it('migrates notes on already-normalized families without losing existing notes and is safe to rerun', async () => {
    await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(), path('videos/video-a')), {
      comments: [{ id: 'legacy-note', text: 'Move to private notes' }],
    }));
    const beforeCheck = (await getDoc(doc(owner(), path('videos/video-a')))).data();
    const releaseCheck = () => promisify(execFile)(process.execPath, [
      '../scripts/migrate-firestore.mjs', '--project', 'demo-haevn-rules', '--family', familyId, '--check-video-notes',
    ], { env: process.env, timeout: 20_000 });
    await expect(releaseCheck()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('BLOCK public video notes') });
    expect((await getDoc(doc(owner(), path('videos/video-a')))).data()).toEqual(beforeCheck);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await promisify(execFile)(process.execPath, [
        '../scripts/migrate-firestore.mjs', '--project', 'demo-haevn-rules', '--family', familyId, '--apply',
      ], { env: process.env, timeout: 20_000 });
    }
    expect((await getDoc(doc(owner(), path('videos/video-a')))).data()?.comments).toBeUndefined();
    const notes = (await getDoc(doc(owner(), path('videoNotes/video-a')))).data();
    expect(notes?.comments).toHaveLength(2);
    expect(notes?.contentGeneration).toBe(2);
    const checked = await releaseCheck();
    expect(checked.stdout).toContain('Notes release check passed.');
    expect(checked.stdout).toContain('0 writes committed.');
    expect((await getDoc(doc(owner(), path('videoNotes/video-a')))).data()).toEqual(notes);
  }, 60_000);
  it('blocks unmigrated aggregate data while allowing sealed rollback notes after migration', async () => {
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), path()), { migrations: {} });
      await setDoc(doc(context.firestore(), path('data/appData')), {
        videos: [{ id: 'legacy-video', comments: [{ text: 'Retained rollback note' }] }],
      });
    });
    const releaseCheck = (...extraArgs: string[]) => promisify(execFile)(process.execPath, [
      '../scripts/migrate-firestore.mjs', '--project', 'demo-haevn-rules', '--family', familyId, '--check-video-notes', ...extraArgs,
    ], { env: process.env, timeout: 20_000 });
    await expect(releaseCheck('--apply')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('is read-only') });
    const original = (await getDoc(doc(owner(), path('data/appData')))).data();
    await expect(releaseCheck()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('BLOCK unmigrated legacy data') });
    await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(), path()), {
      migrations: { v1ToV2: { completed: true, credentialsScrubbed: true } },
    }));
    const checked = await releaseCheck();
    expect(checked.stdout).toContain('0 blocking findings; 1 sealed rollback documents');
    expect(checked.stdout).toContain('Notes release check passed.');
    expect((await getDoc(doc(owner(), path('data/appData')))).data()).toEqual(original);
    await assertFails(getDoc(doc(child(), path('data/appData'))));
  }, 60_000);
  it('reserves login attempts atomically under concurrent requests', async () => {
    process.env.GCLOUD_PROJECT = 'demo-haevn-rules';
    const { assertLoginAllowed } = await import('../src/security');
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () =>
      assertLoginAllowed([{ key: 'concurrent-login-reservation', limit: 2 }])
    ));
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(2);
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(6);
  }, 30_000);
});
