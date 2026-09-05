import { Router } from 'express';
import { FieldValue, type DocumentData, type UpdateData } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminAuth, adminDb } from '../admin';
import { cleanMember } from '../family';
import { asyncRoute, HttpError, requireAuth, requireFamilyParent } from '../http';
import { credentialLookup, generatePin, normalizeEmail, normalizeName, sha256 } from '../security';

const router = Router();

const createAvailableChildCredential = async (name: string): Promise<{ pin: string; lookup: string }> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pin = generatePin();
    const lookup = credentialLookup(name, pin);
    if (!(await adminDb.doc(`childCredentials/${lookup}`).get()).exists) return { pin, lookup };
  }
  throw new HttpError(503, 'A child PIN could not be generated. Please try again.', 'pin_generation_failed');
};

router.patch('/api/families/:familyId/members/:memberId', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const memberId = String(request.params.memberId);
  await requireFamilyParent(request, familyId);
  const parsed = z.object({
    name: z.string().trim().min(1).max(100).optional(),
    relationship: z.string().trim().max(50).optional(),
  }).refine(value => Object.keys(value).length > 0).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'No valid member changes were provided.', 'invalid_request');

  const familyRef = adminDb.doc(`families/${familyId}`);
  const memberRef = familyRef.collection('members').doc(memberId);
  const initialMember = await memberRef.get();
  if (!initialMember.exists) throw new HttpError(404, 'Family member not found.', 'member_not_found');
  const renamingChild = initialMember.get('role') === 'child'
    && Boolean(parsed.data.name)
    && normalizeName(String(initialMember.get('name') || '')) !== normalizeName(parsed.data.name!);
  const nextCredential = renamingChild
    ? await createAvailableChildCredential(parsed.data.name!)
    : null;
  let childAuthUid = '';
  await adminDb.runTransaction(async transaction => {
    const privateCredentialRef = familyRef.collection('privateCredentials').doc(memberId);
    const [familySnap, memberSnap, privateCredentialSnap] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(memberRef),
      transaction.get(privateCredentialRef),
    ]);
    if (!familySnap.exists || !memberSnap.exists) throw new HttpError(404, 'Family member not found.', 'member_not_found');
    if (familySnap.get('deletionPending') === true || memberSnap.get('deletionPending') === true) {
      throw new HttpError(409, 'This family member is being removed.', 'member_deletion_pending');
    }
    if (memberSnap.get('role') === 'child' && parsed.data.name && !nextCredential
      && normalizeName(String(memberSnap.get('name') || '')) !== normalizeName(parsed.data.name)) {
      throw new HttpError(409, 'The child profile changed. Refresh and try again.', 'member_changed');
    }
    const members = (familySnap.get('members') || []) as Array<Record<string, unknown>>;
    let memberUpdates: UpdateData<DocumentData> = { ...parsed.data, updatedAt: FieldValue.serverTimestamp() };
    if (nextCredential) {
      if (memberSnap.get('role') !== 'child') throw new HttpError(409, 'The member role changed. Try again.', 'member_changed');
      const previousLookup = String(privateCredentialSnap.get('lookup') || '');
      const nextVersion = Number(memberSnap.get('credentialVersion') || 1) + 1;
      childAuthUid = String(memberSnap.get('authUid') || `child_${memberId}`);
      if (previousLookup) transaction.delete(adminDb.doc(`childCredentials/${previousLookup}`));
      transaction.create(adminDb.doc(`childCredentials/${nextCredential.lookup}`), {
        familyId,
        childId: memberId,
        credentialVersion: nextVersion,
        createdAt: FieldValue.serverTimestamp(),
      });
      transaction.set(privateCredentialRef, {
        lookup: nextCredential.lookup,
        credentialVersion: nextVersion,
        updatedAt: FieldValue.serverTimestamp(),
      });
      memberUpdates = { ...memberUpdates, credentialVersion: nextVersion };
    }
    transaction.update(memberRef, memberUpdates);
    transaction.update(familyRef, {
      members: members.map(member => member.id === memberId ? cleanMember({ ...member, ...memberUpdates }) : cleanMember(member)),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  if (nextCredential) {
    await adminAuth.revokeRefreshTokens(childAuthUid).catch(() => undefined);
    const notificationTokens = await adminDb.collection(`families/${familyId}/notificationTokens`)
      .where('memberId', '==', memberId)
      .get();
    if (!notificationTokens.empty) {
      const cleanup = adminDb.batch();
      notificationTokens.docs.forEach(item => {
        cleanup.delete(item.ref);
        cleanup.delete(adminDb.doc(`notificationTokenOwners/${item.id}`));
      });
      await cleanup.commit();
    }
  }
  response.json({ updated: true, ...(nextCredential ? { pin: nextCredential.pin } : {}) });
}));

router.delete('/api/families/:familyId/members/:memberId', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const memberId = String(request.params.memberId);
  const token = await requireFamilyParent(request, familyId);
  const familyRef = adminDb.doc(`families/${familyId}`);
  const memberRef = familyRef.collection('members').doc(memberId);
  const [familySnap, memberSnap] = await Promise.all([familyRef.get(), memberRef.get()]);
  if (!familySnap.exists || !memberSnap.exists) throw new HttpError(404, 'Family member not found.', 'member_not_found');
  if (memberSnap.get('role') === 'child') {
    throw new HttpError(409, 'Use the child removal endpoint for child profiles.', 'child_endpoint_required');
  }
  if (familySnap.get('ownerId') === memberId) {
    throw new HttpError(409, 'The family owner cannot be removed.', 'owner_cannot_be_removed');
  }
  if (memberId !== token.uid && familySnap.get('ownerId') !== token.uid) {
    throw new HttpError(403, 'Only the family owner can remove another adult.', 'owner_required');
  }

  const members = (familySnap.get('members') || []) as Array<Record<string, unknown>>;
  const nextMembers = members.filter(member => member.id !== memberId).map(cleanMember);
  const sharingRules = { ...(familySnap.get('sharingRules') || {}) } as Record<string, string[]>;
  delete sharingRules[memberId];
  Object.keys(sharingRules).forEach(senderId => {
    sharingRules[senderId] = sharingRules[senderId].filter(recipientId => recipientId !== memberId);
  });
  const batch = adminDb.batch();
  batch.delete(memberRef);
  const memberEmail = memberSnap.get('email') ? normalizeEmail(String(memberSnap.get('email'))) : '';
  if (memberSnap.get('status') === 'pending' && memberEmail) {
    const activeInviteRef = adminDb.doc(`activeFamilyInvites/${sha256(`${familyId}\0${memberEmail}`)}`);
    const activeInvite = await activeInviteRef.get();
    const tokenHash = String(activeInvite.get('tokenHash') || '');
    const activePendingMemberId = String(activeInvite.get('pendingMemberId') || '');
    if (tokenHash && activePendingMemberId === memberId) {
      batch.set(adminDb.doc(`familyInvites/${tokenHash}`), {
        status: 'revoked',
        revokedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      batch.delete(activeInviteRef);
    }
  }
  if (memberSnap.get('status') === 'active') batch.delete(adminDb.doc(`users/${memberId}`));
  batch.update(familyRef, {
    members: nextMembers,
    memberEmails: nextMembers
      .map(member => member.email ? normalizeEmail(member.email) : '')
      .filter(Boolean),
    sharingRules,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
  const notificationTokens = await adminDb.collection(`families/${familyId}/notificationTokens`)
    .where('memberId', '==', memberId)
    .get();
  if (!notificationTokens.empty) {
    const cleanup = adminDb.batch();
    notificationTokens.docs.forEach(item => {
      cleanup.delete(item.ref);
      cleanup.delete(adminDb.doc(`notificationTokenOwners/${item.id}`));
    });
    await cleanup.commit();
  }
  if (memberSnap.get('status') === 'active') {
    await adminAuth.revokeRefreshTokens(String(memberSnap.get('authUid') || memberId)).catch(() => undefined);
  }
  response.status(204).send();
}));

export default router;
