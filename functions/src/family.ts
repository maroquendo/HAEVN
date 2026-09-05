import type { DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { normalizeContentGeneration } from './familyContentBarrier';
import { HttpError } from './http';
import { normalizeEmail } from './security';

export interface FamilyMemberRecord {
  id: string;
  name: string;
  avatarUrl: string;
  role: 'parent' | 'child';
  status: 'active' | 'pending';
  email?: string;
  relationship?: string;
  suspended?: boolean;
  credentialVersion?: number;
  authUid?: string;
}

export const cleanMember = (member: Record<string, unknown> | FamilyMemberRecord): FamilyMemberRecord => ({
  id: String(member.id || ''),
  name: String(member.name || 'Family member'),
  avatarUrl: String(member.avatarUrl || ''),
  role: member.role === 'child' ? 'child' : 'parent',
  status: member.status === 'pending' ? 'pending' : 'active',
  ...(member.email ? { email: normalizeEmail(String(member.email)) } : {}),
  ...(member.relationship ? { relationship: String(member.relationship) } : {}),
  ...(member.suspended === true ? { suspended: true } : {}),
  ...(typeof member.credentialVersion === 'number' ? { credentialVersion: member.credentialVersion } : {}),
  ...(member.authUid ? { authUid: String(member.authUid) } : {}),
});

export const publicMember = (member: FamilyMemberRecord): Omit<FamilyMemberRecord, 'authUid' | 'credentialVersion'> => {
  const { authUid: _authUid, credentialVersion: _credentialVersion, ...safe } = member;
  return safe;
};

/**
 * Strip every known legacy credential container at the API boundary. The
 * migration deletes these fields, but reads must remain safe while rollout is
 * in progress or if a partially migrated document is encountered.
 */
export const publicFamilyRecord = (family: Record<string, unknown>): Record<string, unknown> => {
  const safe = { ...family };
  for (const key of ['pin', 'parentPin', 'parentPins', 'childPins', 'pins', 'privateCredentials', 'secrets']) {
    delete safe[key];
  }
  return safe;
};

export const parentFromToken = (token: DecodedIdToken, displayName?: string): FamilyMemberRecord => {
  const name = displayName?.trim() || token.name || token.email?.split('@')[0] || 'Parent';
  return {
    id: token.uid,
    name,
    avatarUrl: token.picture || '/apple-touch-icon.png',
    role: 'parent',
    status: 'active',
    email: token.email ? normalizeEmail(token.email) : undefined,
    authUid: token.uid,
  };
};

export const loadFamily = async (familyId: string): Promise<Record<string, unknown> | null> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const [familySnap, membersSnap] = await Promise.all([
    familyRef.get(),
    familyRef.collection('members').get(),
  ]);
  if (!familySnap.exists) return null;

  const family = familySnap.data() || {};
  const subcollectionMembers = membersSnap.docs.map(doc => publicMember(cleanMember({ id: doc.id, ...doc.data() })));
  const legacyMembers = Array.isArray(family.members)
    ? (family.members as Array<Record<string, unknown>>).map(item => publicMember(cleanMember(item)))
    : [];

  return {
    ...publicFamilyRecord(family),
    id: familyId,
    contentGeneration: normalizeContentGeneration(family.contentGeneration),
    contentResetInProgress: family.contentResetInProgress === true,
    members: subcollectionMembers.length > 0 ? subcollectionMembers : legacyMembers,
  };
};

export const bootstrapFamilyForParent = async (
  token: DecodedIdToken,
  displayName?: string
): Promise<Record<string, unknown>> => {
  const userRef = adminDb.doc(`users/${token.uid}`);
  const deletionMarkerRef = adminDb.doc(`accountDeletionRequests/${token.uid}`);
  const [existingMembership, deletionMarker] = await Promise.all([
    userRef.get(),
    deletionMarkerRef.get(),
  ]);
  if (deletionMarker.exists) {
    throw new HttpError(409, 'Your account deletion is still in progress. Retry the deletion before creating another family.', 'account_deletion_pending');
  }
  if (existingMembership.exists) {
    const existingFamilyId = String(existingMembership.get('familyId'));
    const membership = await adminDb.doc(`families/${existingFamilyId}/members/${token.uid}`).get();
    if (!membership.exists || membership.get('role') !== 'parent' || membership.get('status') !== 'active' || membership.get('suspended') === true) {
      throw new HttpError(403, 'An active parent membership is required.', 'parent_required');
    }
    const family = await loadFamily(existingFamilyId);
    if (family?.deletionPending === true) {
      throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
    }
    if (family) return family;
  }

  const familyId = `family_${token.uid}`;
  const familyRef = adminDb.doc(`families/${familyId}`);
  const member = parentFromToken(token, displayName);
  const memberRef = familyRef.collection('members').doc(token.uid);
  const controlsRef = familyRef.collection('settings').doc('controls');
  const legacyDataRef = familyRef.collection('data').doc('appData');

  await adminDb.runTransaction(async transaction => {
    const [userSnap, familySnap, latestDeletionMarker] = await Promise.all([
      transaction.get(userRef),
      transaction.get(familyRef),
      transaction.get(deletionMarkerRef),
    ]);

    if (latestDeletionMarker.exists) {
      throw new HttpError(409, 'Your account deletion is still in progress. Retry the deletion before creating another family.', 'account_deletion_pending');
    }
    if (userSnap.exists) return;

    if (familySnap.exists) {
      throw new HttpError(
        409,
        'This existing family must be migrated before it can be opened by the new app.',
        'legacy_family_migration_required'
      );
    }

    transaction.create(familyRef, {
      id: familyId,
      name: `${member.name}'s Family`,
      avatarUrl: '/apple-touch-icon.png',
      ownerId: token.uid,
      memberEmails: member.email ? [member.email] : [],
      members: [member],
      schemaVersion: 2,
      contentGeneration: 0,
      contentResetInProgress: false,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(memberRef, {
      ...member,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(userRef, {
      familyId,
      memberId: token.uid,
      role: 'parent',
      email: member.email,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(controlsRef, {
      contentGeneration: 0,
      dailyTimeLimit: 60,
      schedule: { start: '09:00', end: '18:00' },
      isEnabled: false,
      strictPrivacy: true,
      childOverrides: {},
      weekendExtraMinutes: 0,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(legacyDataRef, {
      videos: [],
      subscriptions: [],
      wishes: [],
      parentalControls: {
        dailyTimeLimit: 60,
        schedule: { start: '09:00', end: '18:00' },
        isEnabled: false,
        strictPrivacy: true,
      },
      dailyWatchTime: 0,
      lastResetDate: new Date().toISOString().slice(0, 10),
    });
  });

  const createdFamily = await loadFamily(familyId);
  if (createdFamily?.deletionPending === true) {
    throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
  }
  return createdFamily!;
};

export const recoverLegacyMembership = async (
  token: DecodedIdToken
): Promise<{ familyId: string; member: FamilyMemberRecord } | null> => {
  if (!token.email || token.email_verified !== true) return null;
  const normalizedEmail = normalizeEmail(token.email);
  const families = await adminDb.collection('families')
    .where('memberEmails', 'array-contains', normalizedEmail)
    .limit(2)
    .get();
  if (families.empty) return null;

  const familyDoc = families.docs[0];
  const family = familyDoc.data();
  // v2 invitations must only be accepted through their opaque, single-use
  // token. Email lookup exists solely to migrate active pre-v2 adults.
  if (Number(family.schemaVersion || 1) >= 2) return null;
  const legacyMembers = Array.isArray(family.members)
    ? family.members as Array<Record<string, unknown>>
    : [];
  const oldIndex = legacyMembers.findIndex(item =>
    item.email && normalizeEmail(String(item.email)) === normalizedEmail
  );
  if (oldIndex < 0) return null;

  const oldMember = cleanMember(legacyMembers[oldIndex]);
  if (
    oldMember.role !== 'parent'
    || oldMember.status !== 'active'
    || oldMember.id.startsWith('invite_')
  ) return null;
  const member: FamilyMemberRecord = {
    ...oldMember,
    id: token.uid,
    authUid: token.uid,
    name: token.name || oldMember.name,
    avatarUrl: token.picture || oldMember.avatarUrl,
    email: normalizedEmail,
    status: 'active',
    role: 'parent',
  };
  const updatedMembers: Array<Record<string, unknown> | FamilyMemberRecord> = [...legacyMembers];
  updatedMembers[oldIndex] = member;
  const sharingRules = { ...(family.sharingRules || {}) } as Record<string, string[]>;
  if (oldMember.id !== token.uid && sharingRules[oldMember.id]) {
    sharingRules[token.uid] = sharingRules[oldMember.id];
    delete sharingRules[oldMember.id];
  }

  const familyRef = familyDoc.ref;
  const batch = adminDb.batch();
  batch.set(familyRef.collection('members').doc(token.uid), {
    ...member,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  if (oldMember.id !== token.uid) batch.delete(familyRef.collection('members').doc(oldMember.id));
  batch.set(adminDb.doc(`users/${token.uid}`), {
    familyId: familyDoc.id,
    memberId: token.uid,
    role: 'parent',
    email: normalizedEmail,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  batch.update(familyRef, {
    // Preserve untouched legacy child PIN fields until the dedicated migration
    // has created all HMAC credential records successfully.
    members: updatedMembers,
    sharingRules,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();

  return { familyId: familyDoc.id, member };
};

export const sessionForToken = async (
  token: DecodedIdToken
): Promise<Record<string, unknown> | null> => {
  if (token.role === 'child' && token.familyId && token.childId) {
    if (typeof token.childId !== 'string' || token.childId.includes('/') || !Number.isSafeInteger(token.credentialVersion) || token.credentialVersion < 1) return null;
    const familyId = String(token.familyId);
    const memberSnap = await adminDb.doc(`families/${familyId}/members/${String(token.childId)}`).get();
    if (!memberSnap.exists || memberSnap.get('role') !== 'child' || memberSnap.get('status') !== 'active' || memberSnap.get('suspended') === true) {
      return null;
    }
    if (memberSnap.get('credentialVersion') !== token.credentialVersion) {
      return null;
    }
    const loadedFamily = await loadFamily(familyId);
    if (!loadedFamily || loadedFamily.deletionPending === true) return null;
    const safeMember = publicMember(cleanMember({ id: token.childId, ...memberSnap.data() }));
    const safeFamily = loadedFamily ? {
      id: loadedFamily.id,
      name: loadedFamily.name,
      avatarUrl: loadedFamily.avatarUrl,
      timezone: loadedFamily.timezone,
      schemaVersion: loadedFamily.schemaVersion,
      contentGeneration: normalizeContentGeneration(loadedFamily.contentGeneration),
      contentResetInProgress: loadedFamily.contentResetInProgress === true,
      members: ((loadedFamily.members || []) as FamilyMemberRecord[]).map(item => {
        const safe = publicMember(cleanMember(item));
        const { email: _email, ...withoutEmail } = safe;
        return withoutEmail;
      }),
    } : null;
    return {
      familyId,
      role: 'child',
      member: safeMember,
      family: safeFamily,
    };
  }

  const userSnap = await adminDb.doc(`users/${token.uid}`).get();
  let familyId = userSnap.exists ? String(userSnap.get('familyId') || '') : '';
  let member: FamilyMemberRecord | null = null;

  if (!familyId) {
    const recovered = await recoverLegacyMembership(token);
    familyId = recovered?.familyId || '';
    member = recovered?.member || null;
  }
  if (!familyId) {
    const deletionMarker = await adminDb.doc(`accountDeletionRequests/${token.uid}`).get();
    if (
      deletionMarker.exists
      && deletionMarker.get('ownerUid') === token.uid
      && deletionMarker.get('familyId')
    ) {
      const pendingMember = parentFromToken(token);
      familyId = String(deletionMarker.get('familyId'));
      return {
        familyId,
        role: 'parent',
        member: pendingMember,
        family: {
          id: familyId,
          name: String(deletionMarker.get('familyName') || 'Family pending deletion'),
          avatarUrl: '/apple-touch-icon.png',
          ownerId: token.uid,
          members: [publicMember(pendingMember)],
          schemaVersion: 2,
          deletionPending: true,
        },
        deletionPending: true,
      };
    }
    return null;
  }

  if (!member) {
    const memberSnap = await adminDb.doc(`families/${familyId}/members/${token.uid}`).get();
    if (!memberSnap.exists) return null;
    member = cleanMember({ id: token.uid, ...memberSnap.data() });
  }

  if (member.role !== 'parent' || member.status !== 'active' || member.suspended === true) return null;

  const family = await loadFamily(familyId);
  if (!family) return null;
  if (family.deletionPending === true && family.ownerId !== token.uid) return null;
  return {
    familyId,
    role: member.role,
    member: publicMember(member),
    family,
    ...(family.deletionPending === true ? { deletionPending: true } : {}),
  };
};
