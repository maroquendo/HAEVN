import { Router, type Response } from 'express';
import { z } from 'zod';
import { adminDb } from '../admin';
import {
  assertContentDocumentGeneration,
  assertFamilyContentWriteAllowed,
} from '../familyContentBarrier';
import { isResetConfirmation, resetFamilyContent } from '../familyContentReset';
import {
  asyncRoute,
  type AuthenticatedRequest,
  HttpError,
  requireAuth,
  requireFamilyParent,
} from '../http';

const router = Router();
const generationBodySchema = z.object({
  contentGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();

type ParentDeletableCollection = 'videos' | 'wishes' | 'subscriptions';

const deleteFamilyContentDocument = async (
  request: AuthenticatedRequest,
  response: Response,
  collectionName: ParentDeletableCollection,
  documentId: string
): Promise<void> => {
  const familyId = String(request.params.familyId || '').trim();
  if (!familyId || familyId.length > 160 || !documentId || documentId.length > 200 || documentId.includes('/')) {
    throw new HttpError(400, 'A valid family and content record are required.', 'invalid_request');
  }
  await requireFamilyParent(request, familyId);
  const parsed = generationBodySchema.safeParse(request.body || {});
  if (!parsed.success) {
    throw new HttpError(400, 'The current content generation is required.', 'invalid_request');
  }

  const familyRef = adminDb.doc(`families/${familyId}`);
  const contentRef = familyRef.collection(collectionName).doc(documentId);
  const deleted = await adminDb.runTransaction(async transaction => {
    const family = await transaction.get(familyRef);
    if (!family.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    if (family.get('deletionPending') === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }
    assertFamilyContentWriteAllowed(family, parsed.data.contentGeneration);
    const content = await transaction.get(contentRef);
    if (!content.exists) return false;
    assertContentDocumentGeneration(content, parsed.data.contentGeneration);
    transaction.delete(contentRef);
    if (collectionName === 'videos') transaction.delete(familyRef.collection('videoNotes').doc(documentId));
    return true;
  });

  response.json({ deleted, contentGeneration: parsed.data.contentGeneration });
};

router.delete('/api/families/:familyId/videos/:videoId', requireAuth, asyncRoute(async (request, response) => {
  await deleteFamilyContentDocument(request, response, 'videos', String(request.params.videoId || '').trim());
}));

router.delete('/api/families/:familyId/wishes/:wishId', requireAuth, asyncRoute(async (request, response) => {
  await deleteFamilyContentDocument(request, response, 'wishes', String(request.params.wishId || '').trim());
}));

router.delete('/api/families/:familyId/subscriptions/:subscriptionId', requireAuth, asyncRoute(async (request, response) => {
  await deleteFamilyContentDocument(
    request,
    response,
    'subscriptions',
    String(request.params.subscriptionId || '').trim()
  );
}));

router.delete('/api/families/:familyId/content', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId || '').trim();
  if (!familyId || familyId.length > 160) {
    throw new HttpError(400, 'A valid family is required.', 'invalid_request');
  }
  const token = await requireFamilyParent(request, familyId);
  const parsed = z.object({
    confirmation: z.string().max(20),
    requestId: z.string().uuid(),
  }).strict().safeParse(request.body || {});
  if (!parsed.success || !isResetConfirmation(parsed.data.confirmation)) {
    throw new HttpError(400, 'Type RESET to confirm the family content reset.', 'confirmation_required');
  }
  const family = await adminDb.doc(`families/${familyId}`).get();
  if (!family.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
  if (family.get('ownerId') !== token.uid) {
    throw new HttpError(403, 'Only the family owner can reset all family content.', 'owner_required');
  }

  const result = await resetFamilyContent(familyId, parsed.data.requestId);
  response.json({ reset: true, ...result });
}));

export default router;
