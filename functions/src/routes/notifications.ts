import { Router } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminDb } from '../admin';
import { asyncRoute, HttpError, requireAuth, requireFamilyMember } from '../http';
import { sendFamilyNotification } from '../notifications';
import { consumeFixedWindowQuotas, sha256 } from '../security';

const router = Router();

const deviceSchema = z.object({
  token: z.string().min(20).max(4096),
  platform: z.enum(['web', 'android', 'ios']).default('web'),
  permission: z.string().max(30).optional(),
  userAgent: z.string().max(500).optional(),
});

const resolveFamilyId = async (uid: string, tokenFamilyId?: unknown): Promise<string> => {
  if (tokenFamilyId) return String(tokenFamilyId);
  const user = await adminDb.doc(`users/${uid}`).get();
  const familyId = String(user.get('familyId') || '');
  if (!familyId) throw new HttpError(403, 'A family membership is required.', 'family_membership_required');
  return familyId;
};

router.post('/api/notifications/devices', requireAuth, asyncRoute(async (request, response) => {
  const parsed = deviceSchema.safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A valid notification token is required.', 'invalid_request');
  const authToken = request.authToken!;
  const familyId = await resolveFamilyId(authToken.uid, authToken.familyId);
  await requireFamilyMember(request, familyId);
  const memberId = authToken.role === 'child' ? String(authToken.childId) : authToken.uid;
  await consumeFixedWindowQuotas([
    { scope: `notification-device:${familyId}:${memberId}`, limit: 30, windowMs: 60 * 60 * 1000 },
  ]);
  const tokenId = sha256(parsed.data.token);
  const tokenRef = adminDb.doc(`families/${familyId}/notificationTokens/${tokenId}`);
  const ownerRef = adminDb.doc(`notificationTokenOwners/${tokenId}`);
  await adminDb.runTransaction(async transaction => {
    const previousOwner = await transaction.get(ownerRef);
    const previousFamilyId = String(previousOwner.get('familyId') || '');
    if (previousFamilyId && previousFamilyId !== familyId) {
      transaction.delete(adminDb.doc(`families/${previousFamilyId}/notificationTokens/${tokenId}`));
    }
    transaction.set(tokenRef, {
      token: parsed.data.token,
      platform: parsed.data.platform,
      permission: parsed.data.permission || 'granted',
      userAgent: parsed.data.userAgent || request.header('user-agent') || '',
      role: authToken.role === 'child' ? 'child' : 'parent',
      memberId,
      authUid: authToken.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(ownerRef, {
      familyId,
      memberId,
      authUid: authToken.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  response.status(201).json({ registered: true });
}));

router.delete('/api/notifications/devices', requireAuth, asyncRoute(async (request, response) => {
  const parsed = deviceSchema.pick({ token: true }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A valid notification token is required.', 'invalid_request');
  const authToken = request.authToken!;
  const familyId = await resolveFamilyId(authToken.uid, authToken.familyId);
  await requireFamilyMember(request, familyId);
  const tokenId = sha256(parsed.data.token);
  const tokenRef = adminDb.doc(`families/${familyId}/notificationTokens/${tokenId}`);
  const ownerRef = adminDb.doc(`notificationTokenOwners/${tokenId}`);
  await adminDb.runTransaction(async transaction => {
    const [tokenSnap, ownerSnap] = await Promise.all([
      transaction.get(tokenRef),
      transaction.get(ownerRef),
    ]);
    if (tokenSnap.exists && tokenSnap.get('authUid') !== authToken.uid) {
      throw new HttpError(403, 'That notification token belongs to another account.', 'notification_token_forbidden');
    }
    transaction.delete(tokenRef);
    if (ownerSnap.exists && ownerSnap.get('authUid') === authToken.uid && ownerSnap.get('familyId') === familyId) {
      transaction.delete(ownerRef);
    }
  });
  response.status(204).send();
}));

router.post('/api/families/:familyId/notifications/ai-help', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const authToken = await requireFamilyMember(request, familyId);
  if (authToken.role !== 'child' || !authToken.childId) {
    throw new HttpError(403, 'Only a child can ask their adults for help.', 'child_required');
  }
  const parsed = z.object({
    videoId: z.string().min(1).max(200),
    videoTitle: z.string().trim().min(1).max(300),
  }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A valid video is required.', 'invalid_request');
  const childId = String(authToken.childId);
  const [video, child] = await Promise.all([
    adminDb.doc(`families/${familyId}/videos/${parsed.data.videoId}`).get(),
    adminDb.doc(`families/${familyId}/members/${childId}`).get(),
  ]);
  if (!video.exists || !((video.get('recipientIds') || []) as string[]).includes(childId)) {
    throw new HttpError(403, 'That video is not assigned to this child.', 'video_not_shared');
  }
  await consumeFixedWindowQuotas([
    { scope: `ai-help:${familyId}:${childId}`, limit: 5, windowMs: 10 * 60 * 1000 },
  ]);
  await sendFamilyNotification(
    familyId,
    { roles: ['parent'] },
    {
      title: `${String(child.get('name') || 'Your child')} has a question`,
      body: `They would like a grown-up's help with “${parsed.data.videoTitle}”.`,
    },
    { link: '/?view=history', type: 'ai_help', videoId: parsed.data.videoId }
  );
  response.status(202).json({ notified: true });
}));

export default router;
