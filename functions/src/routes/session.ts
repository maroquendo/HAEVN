import { Router } from 'express';
import { z } from 'zod';
import { bootstrapFamilyForParent, sessionForToken } from '../family';
import { asyncRoute, HttpError, requireAuth } from '../http';

const router = Router();

router.get('/api/session', requireAuth, asyncRoute(async (request, response) => {
  const session = await sessionForToken(request.authToken!);
  response.json({ session });
}));

router.post('/api/families/bootstrap', requireAuth, asyncRoute(async (request, response) => {
  if (request.authToken!.role === 'child') {
    throw new HttpError(403, 'Child accounts cannot create families.', 'parent_required');
  }
  const parsed = z.object({ displayName: z.string().trim().min(1).max(100).optional() }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A valid display name is required.', 'invalid_request');

  const family = await bootstrapFamilyForParent(request.authToken!, parsed.data.displayName);
  response.status(201).json({ family });
}));

export default router;
