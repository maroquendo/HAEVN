import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute, HttpError, requireAuth } from '../http';
import { deleteOwnedFamily, quarantineFamilyDeletion } from '../familyDeletion';

const router = Router();

const deletionSchema = z.object({
  confirmation: z.string().trim().min(1).max(150),
}).strict();

router.delete('/api/families/:familyId/account', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId || '').trim();
  if (!familyId || familyId.length > 160) {
    throw new HttpError(400, 'A valid family is required.', 'invalid_request');
  }
  if (request.authToken!.role === 'child') {
    throw new HttpError(403, 'Only the current family owner can delete this family.', 'owner_required');
  }
  const parsed = deletionSchema.safeParse(request.body || {});
  if (!parsed.success) {
    throw new HttpError(400, 'Type the exact family name or DELETE to confirm.', 'confirmation_required');
  }

  const permit = await quarantineFamilyDeletion(
    familyId,
    request.authToken!.uid,
    parsed.data.confirmation
  );
  await deleteOwnedFamily(permit);
  response.json({ deleted: true });
}));

export default router;
