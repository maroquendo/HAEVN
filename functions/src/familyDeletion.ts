import { FieldValue, Timestamp, type DocumentReference, type Query, type QueryDocumentSnapshot } from './postgres';
import { adminAuth, adminDb } from './admin';
import { listFamilyMediaObjects } from './mediaStorage';
import { HttpError } from './http';
import { sha256 } from './security';

type Data = Record<string, unknown>;

const MAX_DOCUMENTS_PER_SCOPE = 2_000;
const MAX_MEDIA_OBJECTS = 2_000;
const WRITE_BATCH_SIZE = 350;
const MEDIA_DELETE_CONCURRENCY = 20;

/** Every supported family subcollection is named explicitly; no recursive delete is used. */
export const FAMILY_SUBCOLLECTIONS = [
  'members',
  'privateCredentials',
  'private',
  'notificationTokens',
  'videos',
  'videoNotes',
  'playback',
  'usage',
  'wishes',
  'subscriptions',
  'settings',
  'data',
] as const;

const deletionMarkerPath = (ownerUid: string): string => `accountDeletionRequests/${ownerUid}`;

const markerAllowsConfirmation = (marker: Data, confirmation: string): boolean => {
  const suppliedDigest = sha256(confirmation.trim());
  const accepted = Array.isArray(marker.confirmationDigests)
    ? marker.confirmationDigests.map(String)
    : [String(marker.confirmationDigest || '')];
  return accepted.includes(suppliedDigest);
};

const asMemberArray = (value: unknown): Data[] => Array.isArray(value)
  ? value.filter((member): member is Data => Boolean(member && typeof member === 'object'))
  : [];

export const confirmationMatches = (familyName: string, confirmation: string): boolean => {
  const supplied = confirmation.trim();
  return supplied === 'DELETE' || supplied === familyName.trim();
};

export const activeOtherAdultIds = (members: Data[], ownerUid: string): string[] => [...new Set(
  members
    .filter(member => member.role !== 'child' && member.status !== 'pending')
    .map(member => String(member.id || member.authUid || '').trim())
    .filter(memberId => memberId && memberId !== ownerUid)
)];

export const childAuthUids = (members: Data[]): string[] => [...new Set(
  members
    .filter(member => member.role === 'child')
    .map(member => String(member.authUid || (member.id ? `child_${String(member.id)}` : '')).slice(0, 128))
    .filter(Boolean)
)];

const boundedQuery = async (query: Query, scope: string): Promise<QueryDocumentSnapshot[]> => {
  const snapshot = await query.limit(MAX_DOCUMENTS_PER_SCOPE + 1).get();
  if (snapshot.size > MAX_DOCUMENTS_PER_SCOPE) {
    throw new HttpError(
      409,
      `The ${scope} data is too large to remove safely in one request. Contact support to finish the deletion.`,
      'family_cleanup_too_large',
      { scope, maximum: MAX_DOCUMENTS_PER_SCOPE }
    );
  }
  return snapshot.docs;
};

const deleteReferences = async (references: DocumentReference[]): Promise<void> => {
  const unique = [...new Map(references.map(reference => [reference.path, reference])).values()];
  for (let offset = 0; offset < unique.length; offset += WRITE_BATCH_SIZE) {
    const batch = adminDb.batch();
    unique.slice(offset, offset + WRITE_BATCH_SIZE).forEach(reference => batch.delete(reference));
    await batch.commit();
  }
};

const deleteAuthUserIfPresent = async (uid: string, revokeFirst = true): Promise<void> => {
  if (revokeFirst) {
    await adminAuth.revokeRefreshTokens(uid).catch(error => {
      if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
    });
  }
  await adminAuth.deleteUser(uid).catch(error => {
    if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
  });
};

interface DeletionPermit {
  ownerUid: string;
  familyId: string;
  childUids: string[];
}

/**
 * Atomically verifies ownership/confirmation, rejects co-owned families, and
 * quarantines the family before any cleanup starts. The separate marker makes
 * a retry safe even if all family documents were already removed.
 */
export const quarantineFamilyDeletion = async (
  familyId: string,
  ownerUid: string,
  confirmation: string
): Promise<DeletionPermit> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const markerRef = adminDb.doc(deletionMarkerPath(ownerUid));
  return adminDb.runTransaction(async transaction => {
    const [familySnap, markerSnap, membersSnap] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(markerRef),
      transaction.get(familyRef.collection('members').limit(MAX_DOCUMENTS_PER_SCOPE + 1)),
    ]);

    if (membersSnap.size > MAX_DOCUMENTS_PER_SCOPE) {
      throw new HttpError(409, 'This family has too many member records to delete safely.', 'family_cleanup_too_large');
    }

    if (!familySnap.exists) {
      const marker = markerSnap.data() || {};
      if (
        marker.ownerUid !== ownerUid
        || marker.familyId !== familyId
        || !markerAllowsConfirmation(marker, confirmation)
      ) {
        throw new HttpError(404, 'Family not found.', 'family_not_found');
      }
      return {
        ownerUid,
        familyId,
        childUids: Array.isArray(marker.childUids) ? marker.childUids.map(String) : [],
      };
    }

    const family = familySnap.data() || {};
    const familyName = String(family.name || '').trim();
    if (family.ownerId !== ownerUid) {
      throw new HttpError(403, 'Only the current family owner can delete this family.', 'owner_required');
    }
    if (!confirmationMatches(familyName, confirmation)) {
      throw new HttpError(400, 'Type the exact family name or DELETE to confirm.', 'confirmation_mismatch');
    }

    const normalizedMembers: Data[] = membersSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Data));
    const embeddedMembers = asMemberArray(family.members);
    const members = [...normalizedMembers, ...embeddedMembers];
    const schemaVersion = Number(family.schemaVersion || 1);
    const normalizedOwner = normalizedMembers.find(member => String(member.id) === ownerUid);
    const embeddedOwner = embeddedMembers.find(member => String(member.id) === ownerUid);
    const owner = normalizedOwner || embeddedOwner;
    if (
      !owner
      || owner.role === 'child'
      || (schemaVersion >= 2 ? owner.status !== 'active' : owner.status === 'pending')
      || owner.suspended === true
      || (schemaVersion >= 2 && !normalizedOwner)
    ) {
      throw new HttpError(403, 'An active owner membership is required.', 'owner_required');
    }

    const otherAdults = activeOtherAdultIds(members, ownerUid);
    if (otherAdults.length > 0) {
      throw new HttpError(
        409,
        'Remove all other active adults or transfer their access before deleting the family.',
        'other_adults_present',
        { memberIds: otherAdults }
      );
    }

    const children = childAuthUids(members);
    const existingMarker = markerSnap.data() || {};
    if (markerSnap.exists && (
      existingMarker.familyId !== familyId
      || existingMarker.ownerUid !== ownerUid
      || !markerAllowsConfirmation(existingMarker, confirmation)
    )) {
      throw new HttpError(409, 'A different account deletion is already in progress.', 'deletion_already_pending');
    }

    transaction.set(markerRef, {
      ownerUid,
      familyId,
      familyName,
      confirmationDigest: sha256(confirmation.trim()),
      confirmationDigests: [sha256(familyName), sha256('DELETE')],
      childUids: children,
      status: 'quarantined',
      requestedAt: markerSnap.get('requestedAt') || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    }, { merge: true });
    transaction.update(familyRef, {
      deletionPending: true,
      deletionRequestedBy: ownerUid,
      deletionRequestedAt: family.deletionRequestedAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { ownerUid, familyId, childUids: children };
  });
};

const listFamilyDocuments = async (familyId: string): Promise<QueryDocumentSnapshot[]> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const groups = await Promise.all(FAMILY_SUBCOLLECTIONS.map(collectionName =>
    boundedQuery(familyRef.collection(collectionName), collectionName)
  ));
  return groups.flat();
};

const listGlobalFamilyDocuments = async (familyId: string): Promise<QueryDocumentSnapshot[]> => {
  const groups = await Promise.all([
    boundedQuery(adminDb.collection('childCredentials').where('familyId', '==', familyId), 'child credentials'),
    boundedQuery(adminDb.collection('familyInvites').where('familyId', '==', familyId), 'family invitations'),
    boundedQuery(adminDb.collection('activeFamilyInvites').where('familyId', '==', familyId), 'active invitations'),
    boundedQuery(adminDb.collection('notificationTokenOwners').where('familyId', '==', familyId), 'notification owners'),
    boundedQuery(adminDb.collection('users').where('familyId', '==', familyId), 'user mappings'),
    boundedQuery(adminDb.collection('mutationReceipts').where('familyId', '==', familyId), 'saved mutation receipts'),
  ]);
  return groups.flat();
};

const listFamilyMedia = async (familyId: string) => {
  const files = await listFamilyMediaObjects(familyId, MAX_MEDIA_OBJECTS + 1);
  if (files.length > MAX_MEDIA_OBJECTS) {
    throw new HttpError(
      409,
      'This family has too many stored media objects to delete safely in one request.',
      'family_media_cleanup_too_large'
    );
  }
  return files;
};

const deleteFamilyMedia = async (files: Awaited<ReturnType<typeof listFamilyMedia>>): Promise<void> => {
  for (let offset = 0; offset < files.length; offset += MEDIA_DELETE_CONCURRENCY) {
    await Promise.all(files.slice(offset, offset + MEDIA_DELETE_CONCURRENCY)
      .map(async file => {
        try {
          const metadata = await file.metadata();
          await file.delete(metadata.generation);
        } catch (error) {
          if ((error as { code?: unknown }).code !== 'ENOENT' && Number((error as { code?: unknown }).code) !== 404) throw error;
        }
      }));
  }
};

/** Complete a previously quarantined family deletion. Safe to call again after a transient failure. */
export const deleteOwnedFamily = async (permit: DeletionPermit): Promise<void> => {
  const { familyId, ownerUid } = permit;
  const markerRef = adminDb.doc(deletionMarkerPath(ownerUid));
  const familyRef = adminDb.doc(`families/${familyId}`);
  const [familyDocuments, globalDocuments, mediaFiles] = await Promise.all([
    listFamilyDocuments(familyId),
    listGlobalFamilyDocuments(familyId),
    listFamilyMedia(familyId),
  ]);

  const childCredentials = globalDocuments.filter(doc => doc.ref.parent.id === 'childCredentials');
  const invitationsAndTokens = globalDocuments.filter(doc => [
    'familyInvites',
    'activeFamilyInvites',
    'notificationTokenOwners',
  ].includes(doc.ref.parent.id));
  const familyNotificationTokens = familyDocuments.filter(doc => doc.ref.parent.id === 'notificationTokens');

  // Remove all entry points before deleting identities or content.
  await deleteReferences([
    ...childCredentials,
    ...invitationsAndTokens,
    ...familyNotificationTokens,
  ].map(doc => doc.ref));

  for (const childUid of permit.childUids) await deleteAuthUserIfPresent(childUid);
  await deleteFamilyMedia(mediaFiles);

  const ownerMemberPath = `families/${familyId}/members/${ownerUid}`;
  const ownerUserPath = `users/${ownerUid}`;
  await deleteReferences([
    ...familyDocuments,
    ...globalDocuments,
  ].map(doc => doc.ref).filter(reference =>
    reference.path !== ownerMemberPath && reference.path !== ownerUserPath
  ));

  await adminDb.runTransaction(async transaction => {
    const marker = await transaction.get(markerRef);
    if (
      !marker.exists
      || marker.get('ownerUid') !== ownerUid
      || marker.get('familyId') !== familyId
    ) {
      throw new HttpError(409, 'The deletion permit is no longer valid.', 'deletion_permit_invalid');
    }
    transaction.delete(familyRef.collection('members').doc(ownerUid));
    transaction.delete(adminDb.doc(ownerUserPath));
    transaction.delete(familyRef);
    transaction.update(markerRef, {
      status: 'data_deleted',
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  // The adult owner is deliberately the last user identity removed. The marker
  // remains until this succeeds so a transient Admin Auth failure is retryable.
  // Do not revoke separately here: if deleteUser has a transient failure, the
  // owner's current verified session must remain usable for a marker-backed
  // retry. A successful deleteUser invalidates every session by itself.
  await deleteAuthUserIfPresent(ownerUid, false);
  await markerRef.delete().catch(error => {
    console.error('Account deletion completed but its retry marker could not be removed.', error);
  });
};
