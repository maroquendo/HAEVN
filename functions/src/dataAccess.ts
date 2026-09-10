import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Transaction } from './postgres';
import { adminDb } from './admin';
import { HttpError } from './http';

export const validRecordId = (value: unknown, maximum = 180): value is string =>
  typeof value === 'string' && value.length <= maximum && /^[A-Za-z0-9_-]+$/.test(value);

/** Authorization and the protected operation must read the same transaction snapshot. */
export const authorizedFamily = async (transaction: Transaction, token: DecodedIdToken, familyId: string) => {
  if (!validRecordId(familyId, 128)) throw new HttpError(400, 'Invalid family.', 'invalid_family_id');
  const child = token.role === 'child';
  const memberId = child ? token.childId : token.uid;
  if (!validRecordId(memberId, 128) || (child && (token.familyId !== familyId
    || !Number.isSafeInteger(token.credentialVersion) || token.credentialVersion < 1))) {
    throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
  }
  const familyRef = adminDb.doc(`families/${familyId}`);
  const [family, member] = await Promise.all([
    transaction.get(familyRef), transaction.get(familyRef.collection('members').doc(memberId)),
  ]);
  if (!family.exists) throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
  if (family.get('deletionPending') === true) throw new HttpError(409, 'This family is being deleted.', 'family_deletion_pending');
  if (!member.exists || member.get('role') !== (child ? 'child' : 'parent')
    || member.get('status') !== 'active' || member.get('suspended') === true || member.get('deletionPending') === true
    || (child && member.get('credentialVersion') !== token.credentialVersion)) {
    throw new HttpError(child ? 401 : 403, 'This family session is no longer active.', child ? 'child_session_revoked' : 'family_membership_required');
  }
  return { family, member, memberId, child };
};

export const publicJson = (value: unknown): any => {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if ('toDate' in value && typeof value.toDate === 'function') return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(publicJson);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, publicJson(item)]));
};
