import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import { z } from 'zod';
import { FieldValue, Timestamp } from '../postgres';
import { adminDb } from '../admin';
import { authorizedFamily, publicJson, validRecordId } from '../dataAccess';
import { cleanMember, publicFamilyRecord, publicMember } from '../family';
import { assertFamilyContentWriteAllowed, contentDocumentMatchesCurrentFamilyGeneration, familyContentGeneration } from '../familyContentBarrier';
import { asyncRoute, HttpError, requireAuth } from '../http';
import { permittedRecipientIds } from '../sharingPolicy';

const router = Router();
const deny = (message = 'This operation is not permitted.'): never => { throw new HttpError(403, message, 'permission_denied'); };
const plainObject = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const sanitizeJson = (value: unknown, depth = 0): void => {
  if (depth > 25) throw new HttpError(400, 'Data is nested too deeply.', 'invalid_request');
  if (Array.isArray(value)) { value.forEach(item => sanitizeJson(item, depth + 1)); return; }
  if (plainObject(value)) for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key) || key.startsWith('__haevn')) {
      throw new HttpError(400, 'Invalid data field.', 'invalid_request');
    }
    sanitizeJson(item, depth + 1);
  }
};
const safeVideo = (record: Record<string, any>, child: boolean) => {
  const safe: Record<string, any> = { ...record, comments: [] };
  if (safe.sender) safe.sender = publicMember(cleanMember(safe.sender));
  if (Array.isArray(safe.recipients)) safe.recipients = safe.recipients.map((member: any) => publicMember(cleanMember(member)));
  if (child) { delete safe.childPlayback; }
  return safe;
};

router.get('/api/families/:familyId/state', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const state = await adminDb.runTransaction(async transaction => {
    const access = await authorizedFamily(transaction, request.authToken!, familyId);
    const result: Record<string, unknown> = {};
    const base = `families/${familyId}`;
    if (!access.child) result[base] = publicFamilyRecord({ id: familyId, ...access.family.data() });
    const names = ['members', 'videos', 'wishes', 'subscriptions', 'playback', 'usage', 'settings',
      ...(!access.child ? ['videoNotes', 'data'] : [])];
    for (const name of names) {
      let query = adminDb.collection(`${base}/${name}`).limit(5001);
      if (access.child) {
        if (name === 'members') {
          result[`${base}/members/${access.memberId}`] = publicMember(cleanMember({ id: access.memberId, ...access.member.data() }));
          continue;
        }
        if (name === 'videos') query = query.where('recipientIds', 'array-contains', access.memberId);
        if (name === 'wishes') query = query.where('authorId', '==', access.memberId);
        if (name === 'playback' || name === 'usage') query = query.where('childId', '==', access.memberId);
      }
      const records = await transaction.get(query);
      if (records.size > 5000) throw new HttpError(503, 'The family data limit needs attention.', 'family_data_limit');
      for (const document of records.docs) {
        if (name === 'settings' && document.id !== 'controls') continue;
        if (!['members', 'data', 'settings'].includes(name)
          && !contentDocumentMatchesCurrentFamilyGeneration(access.family, document)) continue;
        if (name === 'data' && (access.family.get('schemaVersion') >= 2 || access.family.get('contentGeneration') > 0)) continue;
        const record: Record<string, any> = { id: document.id, ...document.data() };
        for (const field of ['author', 'sender']) if (plainObject(record[field])) record[field] = publicMember(cleanMember(record[field]));
        if (Array.isArray(record.recipients)) record.recipients = record.recipients.map((member: any) => publicMember(cleanMember(member)));
        result[document.ref.path] = name === 'members' ? publicMember(cleanMember(record))
          : name === 'videos' ? safeVideo(record, access.child) : record;
      }
    }
    // Root legacy members can contain old credentials; replace them with the sanitized collection.
    if (result[base]) (result[base] as Record<string, unknown>).members = Object.entries(result)
      .filter(([key]) => key.startsWith(`${base}/members/`)).map(([, record]) => record);
    return { documents: publicJson(result), contentGeneration: familyContentGeneration(access.family), contentResetInProgress: access.family.get('contentResetInProgress') === true };
  });
  response.json(state);
}));

const operationSchema = z.object({
  path: z.string().min(1).max(500),
  data: z.record(z.string(), z.unknown()),
  merge: z.boolean().optional(),
  update: z.boolean().optional(),
}).strict();
const mutationSchema = z.object({ mutationId: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/), operations: z.array(operationSchema).min(1).max(10) }).strict();

router.post('/api/families/:familyId/data', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const parsed = mutationSchema.safeParse(request.body);
  if (!parsed.success) throw new HttpError(400, 'Invalid save request.', 'invalid_request');
  sanitizeJson(parsed.data);
  const { operations, mutationId } = parsed.data;
  const bodyHash = createHash('sha256').update(JSON.stringify(operations)).digest('hex');
  const receiptId = createHash('sha256').update(`${request.authToken!.uid}\0${mutationId}`).digest('hex');
  await adminDb.runTransaction(async transaction => {
    const access = await authorizedFamily(transaction, request.authToken!, familyId);
    const receiptRef = adminDb.doc(`mutationReceipts/${receiptId}`);
    const receipt = await transaction.get(receiptRef);
    if (receipt.exists) {
      if (receipt.get('hash') !== bodyHash || receipt.get('familyId') !== familyId) {
        throw new HttpError(409, 'This save identifier was already used.', 'mutation_conflict');
      }
      return;
    }
    const base = `families/${familyId}`;
    const prepared = new Map<string, { before: Record<string, any>; after: Record<string, any>; exists: boolean }>();
    for (const operation of operations) {
      const parts = operation.path.split('/');
      if (parts[0] !== 'families' || parts[1] !== familyId || ![2, 4].includes(parts.length)
        || !parts.every(part => validRecordId(part)) || prepared.has(operation.path)) deny();
      const snapshot = await transaction.get(adminDb.doc(operation.path));
      if (operation.update && !snapshot.exists) throw new HttpError(404, 'The record no longer exists.', 'record_not_found');
      const before = snapshot.data() || {};
      const data: Record<string, any> = { ...operation.data };
      // Only these two server-authored transforms are accepted at the public boundary.
      for (const [key, value] of Object.entries(data)) {
        if (plainObject(value) && '$op' in value) {
          if (key === 'updatedAt' && value.$op === 'timestamp' && Object.keys(value).length === 1) delete data[key];
          else if (parts[2] === 'videoNotes' && key === 'comments' && value.$op === 'arrayUnion' && Array.isArray(value.values)
            && Object.keys(value).every(item => ['values', '$op'].includes(item))) {
            const merged = Array.isArray(before.comments) ? [...before.comments] : [];
            for (const item of value.values) if (!merged.some(existing => isDeepStrictEqual(existing, item))) merged.push(item);
            data.comments = merged;
          } else throw new HttpError(400, 'Unsupported save operation.', 'invalid_request');
        }
      }
      data.updatedAt = Timestamp.now();
      const after = operation.merge || operation.update ? { ...before, ...data } : data;
      prepared.set(operation.path, { before, after, exists: snapshot.exists });
    }
    for (const [path, { before, after, exists }] of prepared) {
      const parts = path.split('/');
      const kind = parts[2];
      const id = parts[3];
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter(key => !isDeepStrictEqual(after[key], before[key]));
      const requireParent = () => { if (access.child) deny('A parent account is required.'); };
      const assignment = (ids: unknown) => {
        if (!Array.isArray(ids) || ids.length > 20 || ids.some(item => !validRecordId(item, 128))
          || permittedRecipientIds(access.family.data() || {}, request.authToken!.uid, ids).length !== new Set(ids).size) deny('These recipients are not permitted by the family sharing settings.');
      };
      if (!kind) {
        requireParent();
        if (!exists || changed.some(key => !['name', 'avatarUrl', 'treeGraph', 'sharingRules', 'timezone', 'updatedAt'].includes(key))) deny();
        if (changed.includes('sharingRules') && access.family.get('ownerId') !== request.authToken!.uid) deny('Only the family owner can change sharing permissions.');
        continue;
      }
      if (!['videos', 'wishes', 'subscriptions', 'videoNotes', 'settings'].includes(kind)) deny();
      if (!Number.isSafeInteger(after.contentGeneration) || after.contentGeneration < 0) throw new HttpError(400, 'A content generation is required.', 'invalid_content_generation');
      assertFamilyContentWriteAllowed(access.family, after.contentGeneration);
      if (kind === 'videos') {
        requireParent();
        if (after.id !== id || !plainObject(after.sender) || !Array.isArray(after.comments) || after.comments.length) deny();
        if (!exists) {
          if (after.senderId !== request.authToken!.uid || after.sender.id !== request.authToken!.uid) deny();
          assignment(after.recipientIds);
        } else {
          if (after.senderId !== before.senderId || after.sender.id !== before.sender?.id) deny();
          if (changed.some(key => ['recipientIds', 'recipients', 'url', 'sourceVideoId', 'embedUrl', 'localVideoUrl', 'mediaReference', 'directStreamUrl', 'subscriptionId', 'title', 'summary', 'thumbnailUrl', 'platform'].includes(key))) assignment(after.recipientIds);
        }
        delete after.childPlayback;
      } else if (kind === 'wishes') {
        if (after.id !== id) deny();
        if (access.child && (exists || after.authorId !== access.memberId || after.author?.id !== access.memberId
          || typeof after.authorName !== 'string' || after.authorName.length > 100 || after.status !== 'pending'
          || typeof after.text !== 'string' || !after.text.length || after.text.length > 500
          || Object.keys(after).some(key => !['id', 'text', 'status', 'author', 'authorId', 'authorName', 'contentGeneration', 'timestamp', 'recommendations', 'isLoadingRecommendations', 'createdAt', 'updatedAt'].includes(key)))) deny();
      } else if (kind === 'subscriptions') {
        requireParent();
        if (after.id !== id) deny();
        if (!exists) {
          if (after.createdBy !== request.authToken!.uid) deny();
          assignment(after.recipientIds || []);
        } else {
          if (after.createdBy !== before.createdBy || (access.family.get('ownerId') !== request.authToken!.uid && before.createdBy !== request.authToken!.uid)) deny();
          if (!isDeepStrictEqual(after.recipientIds, before.recipientIds)) assignment(after.recipientIds || []);
        }
      } else if (kind === 'videoNotes') {
        requireParent();
        if (!Array.isArray(after.comments) || after.comments.length > 250
          || Object.keys(after).some(key => !['comments', 'contentGeneration', 'updatedAt'].includes(key))) deny();
        const video = prepared.get(`${base}/videos/${id}`)?.after
          || (await transaction.get(adminDb.doc(`${base}/videos/${id}`))).data();
        if (!video || video.id !== id || video.contentGeneration !== after.contentGeneration) deny();
      } else {
        requireParent();
        if (id !== 'controls') deny();
      }
    }
    for (const [path, { after }] of prepared) transaction.set(adminDb.doc(path), after);
    transaction.create(receiptRef, { hash: bodyHash, familyId, createdAt: FieldValue.serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + 30 * 86400_000) });
  });
  response.json({ saved: true, mutationId });
}));

export default router;
