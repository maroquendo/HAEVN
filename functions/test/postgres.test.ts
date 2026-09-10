import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyDocumentWrite, createPostgresStore, decodeValue, DOCUMENT_WRITE_LOCK, encodeValue,
  FieldPath, FieldValue, Timestamp, type QuerySnapshot,
} from '../src/postgres';

// These may run through an SSH tunnel; serial transaction tests deliberately
// include dozens of network round trips rather than mocking PostgreSQL locks.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

describe('document value compatibility', () => {
  it('round-trips nested timestamps including pre-epoch values without losing precision', () => {
    const value = { precise: new Timestamp(123, 456789123), ancient: new Timestamp(-1, 1), nested: [{ date: new Date(0) }] };
    const restored = decodeValue(JSON.parse(JSON.stringify(encodeValue(value))));
    expect(restored.precise).toBeInstanceOf(Timestamp);
    expect(restored.precise.isEqual(value.precise)).toBe(true);
    expect(restored.ancient.isEqual(value.ancient)).toBe(true);
    expect(restored.nested[0].date.toMillis()).toBe(0);
  });

  it('preserves siblings on merge and applies dotted updates and transforms', () => {
    const now = new Timestamp(15, 123);
    const before = { settings: { enabled: true, count: 2 }, tags: [{ id: 'one', name: 'One' }], remove: true };
    const merged = applyDocumentWrite(before, { settings: { count: FieldValue.increment(3) }, touched: FieldValue.serverTimestamp() }, 'merge', now);
    expect(merged.settings).toEqual({ enabled: true, count: 5 });
    expect(merged.touched.isEqual(now)).toBe(true);
    const updated = applyDocumentWrite(merged, {
      'settings.enabled': false, tags: FieldValue.arrayUnion({ name: 'One', id: 'one' }, { id: 'two' }), remove: FieldValue.delete(),
    }, 'update', now);
    expect(updated.settings).toEqual({ enabled: false, count: 5 });
    expect(updated.tags).toHaveLength(2);
    expect(updated.remove).toBeUndefined();
    expect(applyDocumentWrite(updated, { settings: {} }, 'merge').settings).toEqual({});
    expect(applyDocumentWrite(updated, { tags: FieldValue.arrayRemove({ id: 'two' }) }, 'update').tags).toHaveLength(1);
  });

  it('fails closed on invalid values, conflicting paths and unsupported transforms', () => {
    expect(() => encodeValue({ amount: Infinity })).toThrow();
    expect(() => encodeValue({ values: [undefined] })).toThrow();
    expect(() => encodeValue(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow();
    expect(() => encodeValue({ __haevn_type__: 'timestamp', seconds: 1, nanoseconds: 0 })).toThrow();
    expect(() => decodeValue({ __haevn_type__: 'executable', value: 'bad' })).toThrow();
    expect(() => applyDocumentWrite({}, { nested: {}, 'nested.value': 1 }, 'update')).toThrow('Conflicting');
    expect(() => applyDocumentWrite(undefined, { remove: FieldValue.delete() }, 'set')).toThrow();
    expect(() => applyDocumentWrite(undefined, { a: 1 }, 'update')).toThrow('does not exist');
  });
});

const databaseUrl = process.env.HAEVN_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('PostgreSQL document store integration', () => {
  const store = databaseUrl ? createPostgresStore(databaseUrl, { max: 12, connectionTimeoutMillis: 60_000 }) : undefined!;
  beforeAll(async () => { await store.initialize(); });
  beforeEach(async () => { await store.pool.query('TRUNCATE TABLE haevn_documents'); });
  afterAll(async () => { await store.terminate(); });

  it('stores documents without requiring parent records and keeps immutable snapshots', async () => {
    const ref = store.doc('families/one/videos/video');
    expect((await ref.get()).exists).toBe(false);
    await ref.create({ title: 'First', date: new Timestamp(1000, 123456789), nested: { enabled: true } });
    const first = await ref.get();
    expect(first.id).toBe('video');
    expect(first.ref.parent.id).toBe('videos');
    expect(first.get('date').nanoseconds).toBe(123456789);
    first.data()!.nested.enabled = false;
    expect(first.get('nested.enabled')).toBe(true);
    await ref.update({ title: 'Second' });
    const second = await ref.get();
    expect(second.updateTime!.isEqual(first.updateTime!)).toBe(false);
    expect(first.get('title')).toBe('First');
    expect((await store.doc('families/one').get()).exists).toBe(false);
    expect((await store.listCollections()).map(item => item.path)).toEqual(['families']);
    expect((await store.doc('families/one').listCollections()).map(item => item.path)).toEqual(['families/one/videos']);
  });

  it('enforces create/update and timestamp preconditions and rolls back failed batches', async () => {
    const ref = store.doc('families/one');
    await ref.create({ name: 'Initial' });
    await expect(ref.create({ name: 'Duplicate' })).rejects.toMatchObject({ code: 6 });
    const before = await ref.get();
    await ref.update({ name: 'Changed' });
    await expect(ref.update({ name: 'Stale' }, { lastUpdateTime: before.updateTime })).rejects.toMatchObject({ code: 9 });
    const batch = store.batch();
    batch.set(ref, { name: 'Should roll back' });
    batch.update(store.doc('families/missing'), { name: 'Cannot create' });
    await expect(batch.commit()).rejects.toMatchObject({ code: 5 });
    expect((await ref.get()).get('name')).toBe('Changed');
    await expect(ref.delete({ exists: false })).rejects.toMatchObject({ code: 9 });
  });

  it('serializes increments without lost writes and assigns distinct update versions', async () => {
    const ref = store.doc('counters/shared');
    await ref.set({ count: 0 });
    const results = await Promise.all(Array.from({ length: 30 }, () => ref.update({ count: FieldValue.increment(1) })));
    expect((await ref.get()).get('count')).toBe(30);
    expect(new Set(results.map(result => `${result.writeTime.seconds}:${result.writeTime.nanoseconds}`)).size).toBe(30);
  });

  it('protects a missing document authorization check across concurrent transactions', async () => {
    const quota = store.doc('quotas/missing');
    const admitted = await Promise.all(Array.from({ length: 18 }, (_, index) => store.runTransaction(async transaction => {
      const current = await transaction.get(quota);
      const count = Number(current.get('count') || 0);
      if (count >= 4) return false;
      transaction.set(quota, { count: count + 1 });
      transaction.create(store.doc(`admissions/entry_${index}`), { admitted: true });
      return true;
    })));
    expect(admitted.filter(Boolean)).toHaveLength(4);
    expect((await quota.get()).get('count')).toBe(4);
    expect((await store.collection('admissions').get()).size).toBe(4);
  });

  it('protects query absence from phantoms and retries serialization conflicts', async () => {
    const admitted = await Promise.all(Array.from({ length: 12 }, (_, index) => store.runTransaction(async transaction => {
      const existing = await transaction.get(store.collection('locks').where('familyId', '==', 'one'));
      if (!existing.empty) return false;
      transaction.create(store.doc(`locks/candidate_${index}`), { familyId: 'one' });
      return true;
    })));
    expect(admitted.filter(Boolean)).toHaveLength(1);
    let attempts = 0;
    await store.runTransaction(async transaction => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('Injected serialization conflict'), { code: '40001' });
      transaction.set(store.doc('retries/one'), { succeeded: true });
    });
    expect(attempts).toBe(2);
    expect((await store.doc('retries/one').get()).get('succeeded')).toBe(true);
  });

  it('starts its snapshot after a queued revocation writer commits', async () => {
    const member = store.doc('members/one');
    await member.set({ active: true });
    const writer = await store.pool.connect();
    await writer.query('SELECT pg_advisory_lock($1)', [DOCUMENT_WRITE_LOCK]);
    await writer.query('BEGIN');
    await writer.query("UPDATE haevn_documents SET data = '{\"active\":false}'::jsonb WHERE path = 'members/one'");
    const result = store.runTransaction(async transaction => (await transaction.get(member)).get('active'));
    // Wait for the second writer to queue behind the lock, not a fixed sleep.
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const locks = await writer.query("SELECT count(*)::int AS total FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1", [DOCUMENT_WRITE_LOCK]);
      waiting = locks.rows[0].total > 0;
      if (!waiting) await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(waiting).toBe(true);
    await writer.query('COMMIT');
    await writer.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_WRITE_LOCK]);
    writer.release();
    expect(await result).toBe(false);
  });

  it('matches collection scopes, nested fields, membership arrays, timestamps and deterministic cursors', async () => {
    const batch = store.batch();
    for (const [family, id, time] of [['one', 'b', 20], ['one', 'a', 20], ['two', 'c', 10]] as const) {
      batch.set(store.doc(`families/${family}/videos/${id}`), { time: Timestamp.fromMillis(time), recipients: ['child'], status: { active: true }, id });
    }
    batch.set(store.doc('families/one/other/no'), { time: Timestamp.fromMillis(0), recipients: ['child'] });
    await batch.commit();
    expect((await store.collection('families/one/videos').get()).size).toBe(2);
    const all = store.collectionGroup('videos');
    expect((await all.where('status.active', '==', true).where('recipients', 'array-contains', 'child').get()).size).toBe(3);
    expect((await all.where('id', 'in', ['a', 'c']).get()).docs.map(doc => doc.id)).toEqual(['a', 'c']);
    expect((await all.where('time', '<=', Timestamp.fromMillis(10)).get()).docs.map(doc => doc.id)).toEqual(['c']);
    expect((await all.orderBy('time', 'desc').get()).docs.map(doc => doc.id)).toEqual(['b', 'a', 'c']);
    const page = await all.orderBy(FieldPath.documentId()).limit(1).get();
    expect(page.docs[0].id).toBe('a');
    expect((await all.orderBy(FieldPath.documentId()).startAfter(page.docs[0].ref).get()).docs.map(doc => doc.id)).toEqual(['b', 'c']);
    expect((await all.orderBy('time').startAfter((await all.orderBy('time').get()).docs[0]).get()).docs.map(doc => doc.id)).toEqual(['a', 'b']);
    expect((await store.collection('families/one/videos').where(FieldPath.documentId(), '==', 'a').get()).size).toBe(1);
    expect((await all.count().get()).data().count).toBe(3);
    expect(() => all.where('id', 'unsupported', 'a')).toThrow('Unsupported');
  });

  it('rolls back every queued write if a transaction callback fails', async () => {
    await expect(store.runTransaction(async transaction => {
      transaction.set(store.doc('families/one'), { name: 'Never persisted' });
      throw new Error('Abort');
    })).rejects.toThrow('Abort');
    expect((await store.doc('families/one').get()).exists).toBe(false);
  });

  it('reports an initial baseline and added, modified and removed listener changes', async () => {
    const events: QuerySnapshot[] = [];
    let resolveEvent: (() => void) | undefined;
    let rejectEvent: ((error: Error) => void) | undefined;
    const nextEvent = () => new Promise<void>((resolve, reject) => { resolveEvent = resolve; rejectEvent = reject; });
    const first = nextEvent();
    const stop = store.collection('listeners').onSnapshot(snapshot => { events.push(snapshot); resolveEvent?.(); }, error => rejectEvent?.(error));
    try {
      await first;
      expect(events.at(-1)!.empty).toBe(true);
      let received = nextEvent();
      await store.doc('listeners/one').set({ count: 1 }); await received;
      expect(events.at(-1)!.docChanges().map(change => change.type)).toEqual(['added']);
      received = nextEvent();
      await store.doc('listeners/one').update({ count: 2 }); await received;
      expect(events.at(-1)!.docChanges().map(change => change.type)).toEqual(['modified']);
      received = nextEvent();
      await store.doc('listeners/one').delete(); await received;
      expect(events.at(-1)!.docChanges().map(change => change.type)).toEqual(['removed']);
    } finally { stop(); }
  });
});
