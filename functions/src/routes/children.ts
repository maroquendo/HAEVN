import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminAuth, adminDb } from '../admin';
import { cleanupChildReferences, removeChildFromSharingRules } from '../childCleanup';
import { cleanMember, publicMember, type FamilyMemberRecord } from '../family';
import { asyncRoute, HttpError, requireAuth, requireFamilyParent } from '../http';
import {
  assertLoginAllowed,
  assertScopedAttemptAllowed,
  clearScopedFailures,
  childLoginRateScopes,
  clearCredentialLoginFailures,
  credentialLookup,
  generatePin,
  normalizeName,
  parentPinDigest,
  recordScopedFailure,
  requestNetworkAddress,
  safeDigestEqual,
} from '../security';

const router = Router();

const childLoginSchema = z.object({
  firstName: z.string().trim().min(1).max(100),
  pin: z.string().regex(/^\d{4,6}$/),
});

const publicChild = (member: FamilyMemberRecord) => publicMember(cleanMember(member));

const deleteMemberNotificationTokens = async (familyId: string, memberId: string): Promise<void> => {
  const snapshot = await adminDb.collection(`families/${familyId}/notificationTokens`)
    .where('memberId', '==', memberId)
    .get();
  if (snapshot.empty) return;
  const batch = adminDb.batch();
  snapshot.docs.forEach(item => {
    batch.delete(item.ref);
    batch.delete(adminDb.doc(`notificationTokenOwners/${item.id}`));
  });
  await batch.commit();
};

const createAvailableCredential = async (name: string): Promise<{ pin: string; lookup: string }> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pin = generatePin();
    const lookup = credentialLookup(name, pin);
    if (!(await adminDb.doc(`childCredentials/${lookup}`).get()).exists) return { pin, lookup };
  }
  throw new HttpError(503, 'A child PIN could not be generated. Please try again.', 'pin_generation_failed');
};

router.post('/api/child-sessions', asyncRoute(async (request, response) => {
  const parsed = childLoginSchema.safeParse(request.body || {});
  if (!parsed.success) {
    throw new HttpError(400, 'Enter the exact child name and four-to-six-digit PIN.', 'invalid_credentials');
  }

  const lookup = credentialLookup(parsed.data.firstName, parsed.data.pin);
  const loginScopes = childLoginRateScopes(requestNetworkAddress(request), parsed.data.firstName, lookup);
  await assertLoginAllowed(loginScopes);
  // Read the lookup and live member in one consistent transaction. Otherwise a
  // PIN rotation between those reads could exchange an old PIN for a new token.
  const login = await adminDb.runTransaction(async transaction => {
    const credentialSnap = await transaction.get(adminDb.doc(`childCredentials/${lookup}`));
    if (!credentialSnap.exists) return null;
    const familyId = String(credentialSnap.get('familyId') || '');
    const childId = String(credentialSnap.get('childId') || '');
    if (!familyId || familyId.includes('/') || !childId || childId.includes('/')) return null;
    const [memberSnap, familySnap, privateCredential] = await Promise.all([
      transaction.get(adminDb.doc(`families/${familyId}/members/${childId}`)),
      transaction.get(adminDb.doc(`families/${familyId}`)),
      transaction.get(adminDb.doc(`families/${familyId}/privateCredentials/${childId}`)),
    ]);
    if (!memberSnap.exists || !familySnap.exists || familySnap.get('deletionPending') === true
      || memberSnap.get('role') !== 'child' || memberSnap.get('status') !== 'active'
      || memberSnap.get('deletionPending') === true || privateCredential.get('lookup') !== lookup) return null;
    return { familyId, childId, member: cleanMember({ id: childId, ...memberSnap.data() }) };
  });

  if (!login) {
    throw new HttpError(401, 'The child name and PIN did not match.', 'invalid_credentials');
  }
  const { familyId, childId, member } = login;
  if (
    member.role !== 'child' ||
    member.status !== 'active' ||
    member.suspended === true ||
    normalizeName(member.name) !== normalizeName(parsed.data.firstName) ||
    !Number.isSafeInteger(member.credentialVersion) || Number(member.credentialVersion) < 1
  ) {
    throw new HttpError(401, 'The child name and PIN did not match.', 'invalid_credentials');
  }

  const credentialVersion = Number(member.credentialVersion || 1);
  const authUid = member.authUid || `child_${childId}`;
  const customToken = await adminAuth.createCustomToken(authUid, {
    role: 'child',
    familyId,
    childId,
    credentialVersion,
  });
  await clearCredentialLoginFailures(loginScopes);

  response.json({
    customToken,
    familyId,
    user: publicChild({ ...member, authUid }),
  });
}));

router.post('/api/families/:familyId/children', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  await requireFamilyParent(request, familyId);
  const parsed = z.object({
    name: z.string().trim().min(1).max(100),
    relationship: z.string().trim().max(50).optional(),
  }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A child name is required.', 'invalid_request');

  const familyRef = adminDb.doc(`families/${familyId}`);
  const childId = `child_${randomUUID()}`;
  const authUid = `child_${childId}`.slice(0, 128);
  const { pin, lookup } = await createAvailableCredential(parsed.data.name);
  const member: FamilyMemberRecord = {
    id: childId,
    authUid,
    name: parsed.data.name,
    avatarUrl: '/apple-touch-icon.png',
    role: 'child',
    status: 'active',
    suspended: false,
    relationship: parsed.data.relationship || 'Child',
    credentialVersion: 1,
  };

  await adminDb.runTransaction(async transaction => {
    const familySnap = await transaction.get(familyRef);
    if (!familySnap.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    if (familySnap.get('deletionPending') === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }
    const members = Array.isArray(familySnap.get('members'))
      ? familySnap.get('members') as Array<Record<string, unknown>>
      : [];
    if (members.filter(item => item.role === 'child').length >= 20) {
      throw new HttpError(409, 'This family has reached the child profile limit.', 'child_limit_reached');
    }

    transaction.create(familyRef.collection('members').doc(childId), {
      ...member,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(adminDb.doc(`childCredentials/${lookup}`), {
      familyId,
      childId,
      credentialVersion: 1,
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.set(familyRef.collection('privateCredentials').doc(childId), {
      lookup,
      credentialVersion: 1,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: [...members.filter(item => item.id !== childId), member].map(cleanMember),
      schemaVersion: 2,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  response.status(201).json({ user: { ...publicChild(member), joinPin: pin }, pin });
}));

router.post('/api/families/:familyId/children/:childId/pin', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const childId = String(request.params.childId);
  await requireFamilyParent(request, familyId);

  const familyRef = adminDb.doc(`families/${familyId}`);
  const memberRef = familyRef.collection('members').doc(childId);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists || memberSnap.get('role') !== 'child') {
    throw new HttpError(404, 'Child profile not found.', 'child_not_found');
  }
  const member = cleanMember({ id: childId, ...memberSnap.data() });
  const { pin, lookup } = await createAvailableCredential(member.name);

  await adminDb.runTransaction(async transaction => {
    const [credentialSnap, latestMember, familySnap] = await Promise.all([
      transaction.get(familyRef.collection('privateCredentials').doc(childId)),
      transaction.get(memberRef),
      transaction.get(familyRef),
    ]);
    if (!latestMember.exists || !familySnap.exists) {
      throw new HttpError(404, 'Child profile not found.', 'child_not_found');
    }
    if (latestMember.get('role') !== 'child' || normalizeName(String(latestMember.get('name'))) !== normalizeName(member.name)) {
      throw new HttpError(409, 'The child profile changed. Refresh and try again.', 'member_changed');
    }
    if (familySnap.get('deletionPending') === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }
    if (latestMember.get('deletionPending') === true) {
      throw new HttpError(409, 'This child profile is being removed.', 'child_deletion_pending');
    }
    const oldLookup = String(credentialSnap.get('lookup') || '');
    const nextVersion = Number(latestMember.get('credentialVersion') || 1) + 1;
    const members = (familySnap.get('members') || []) as Array<Record<string, unknown>>;

    if (oldLookup) transaction.delete(adminDb.doc(`childCredentials/${oldLookup}`));
    transaction.create(adminDb.doc(`childCredentials/${lookup}`), {
      familyId,
      childId,
      credentialVersion: nextVersion,
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.set(familyRef.collection('privateCredentials').doc(childId), {
      lookup,
      credentialVersion: nextVersion,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(memberRef, {
      credentialVersion: nextVersion,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: members.map(item => item.id === childId
        ? cleanMember({ ...item, credentialVersion: nextVersion })
        : cleanMember(item)),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  await adminAuth.revokeRefreshTokens(member.authUid || `child_${childId}`).catch(() => undefined);
  await deleteMemberNotificationTokens(familyId, childId);
  response.json({ pin, credentialVersion: Number(member.credentialVersion || 1) + 1 });
}));

router.put('/api/families/:familyId/children/:childId/suspension', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const childId = String(request.params.childId);
  await requireFamilyParent(request, familyId);
  const parsed = z.object({ suspended: z.boolean() }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A suspension state is required.', 'invalid_request');

  const familyRef = adminDb.doc(`families/${familyId}`);
  const memberRef = familyRef.collection('members').doc(childId);
  let authUid = `child_${childId}`;
  await adminDb.runTransaction(async transaction => {
    const [memberSnap, familySnap] = await Promise.all([transaction.get(memberRef), transaction.get(familyRef)]);
    if (!memberSnap.exists || memberSnap.get('role') !== 'child' || !familySnap.exists) throw new HttpError(404, 'Child profile not found.', 'child_not_found');
    if (familySnap.get('deletionPending') === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }
    if (memberSnap.get('deletionPending') === true) {
      throw new HttpError(409, 'This child profile is being removed.', 'child_deletion_pending');
    }
    authUid = String(memberSnap.get('authUid') || authUid);
    const nextVersion = Number(memberSnap.get('credentialVersion') || 1) + 1;
    const members = (familySnap.get('members') || []) as Array<Record<string, unknown>>;
    transaction.update(memberRef, {
      suspended: parsed.data.suspended,
      credentialVersion: nextVersion,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: members.map(item => item.id === childId
        ? cleanMember({ ...item, suspended: parsed.data.suspended, credentialVersion: nextVersion })
        : cleanMember(item)),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  await adminAuth.revokeRefreshTokens(authUid).catch(() => undefined);
  if (parsed.data.suspended) await deleteMemberNotificationTokens(familyId, childId);
  response.json({ suspended: parsed.data.suspended });
}));

router.delete('/api/families/:familyId/children/:childId', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const childId = String(request.params.childId);
  await requireFamilyParent(request, familyId);
  const familyRef = adminDb.doc(`families/${familyId}`);
  const memberRef = familyRef.collection('members').doc(childId);
  let authUid = `child_${childId}`;
  await adminDb.runTransaction(async transaction => {
    const [memberSnap, credentialSnap, familySnap] = await Promise.all([
      transaction.get(memberRef),
      transaction.get(familyRef.collection('privateCredentials').doc(childId)),
      transaction.get(familyRef),
    ]);
    if (!memberSnap.exists || memberSnap.get('role') !== 'child' || !familySnap.exists) {
      throw new HttpError(404, 'Child profile not found.', 'child_not_found');
    }
    authUid = String(memberSnap.get('authUid') || authUid);
    const oldLookup = String(credentialSnap.get('lookup') || '');
    const nextVersion = Number(memberSnap.get('credentialVersion') || 1) + 1;
    if (oldLookup) transaction.delete(adminDb.doc(`childCredentials/${oldLookup}`));
    transaction.delete(familyRef.collection('privateCredentials').doc(childId));
    transaction.update(memberRef, {
      deletionPending: true,
      suspended: true,
      credentialVersion: nextVersion,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: ((familySnap.get('members') || []) as Array<Record<string, unknown>>).map(item => item.id === childId
        ? cleanMember({ ...item, suspended: true, credentialVersion: nextVersion })
        : cleanMember(item)),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  // The transaction above removes credential entry points and marks the member
  // before scanning, preventing fresh sessions or parent PIN rotation races.
  await adminAuth.revokeRefreshTokens(authUid).catch(() => undefined);
  await adminAuth.deleteUser(authUid).catch(error => {
    if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
  });
  await cleanupChildReferences(familyId, childId, authUid);

  await adminDb.runTransaction(async transaction => {
    const [memberSnap, familySnap] = await Promise.all([
      transaction.get(memberRef),
      transaction.get(familyRef),
    ]);
    if (!memberSnap.exists || !familySnap.exists) throw new HttpError(404, 'Child profile not found.', 'child_not_found');
    transaction.delete(familyRef.collection('privateCredentials').doc(childId));
    transaction.delete(memberRef);
    transaction.delete(adminDb.doc(`users/${authUid}`));
    transaction.update(familyRef, {
      members: ((familySnap.get('members') || []) as Array<Record<string, unknown>>)
        .filter(item => item.id !== childId)
        .map(cleanMember),
      sharingRules: removeChildFromSharingRules(familySnap.get('sharingRules'), childId),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  response.status(204).send();
}));

const parentPinSchema = z.object({ pin: z.string().regex(/^\d{4,6}$/) });

router.get('/api/families/:familyId/parent-pin', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const token = await requireFamilyParent(request, familyId);
  const snap = await adminDb.doc(`families/${familyId}/private/parentPins`).get();
  response.json({ configured: Boolean(snap.get(token.uid)) });
}));

router.put('/api/families/:familyId/parent-pin', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const token = await requireFamilyParent(request, familyId);
  const parsed = parentPinSchema.safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Enter a four-to-six-digit PIN.', 'invalid_pin');
  await adminDb.doc(`families/${familyId}/private/parentPins`).set({
    [token.uid]: parentPinDigest(familyId, token.uid, parsed.data.pin),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  await clearScopedFailures(`parent-pin:${familyId}:${token.uid}`);
  response.status(204).send();
}));

router.post('/api/families/:familyId/parent-pin/verify', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const token = await requireFamilyParent(request, familyId);
  const parsed = parentPinSchema.safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Enter a four-to-six-digit PIN.', 'invalid_pin');
  const rateScope = `parent-pin:${familyId}:${token.uid}`;
  await assertScopedAttemptAllowed(rateScope);
  const snap = await adminDb.doc(`families/${familyId}/private/parentPins`).get();
  const stored = String(snap.get(token.uid) || '');
  const supplied = parentPinDigest(familyId, token.uid, parsed.data.pin);
  const valid = Boolean(stored && safeDigestEqual(stored, supplied));
  if (valid) await clearScopedFailures(rateScope);
  else await recordScopedFailure(rateScope);
  response.json({ valid });
}));

export default router;
