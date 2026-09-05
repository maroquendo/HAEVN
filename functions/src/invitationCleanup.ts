import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { adminDb } from './admin';
import { config } from './config';
import { cleanMember } from './family';
import { normalizeEmail, sha256 } from './security';

const CLEANUP_BATCH_SIZE = 100;

type MemberData = Record<string, unknown>;

export const activeInviteMatches = (
  activeInvite: MemberData | undefined,
  tokenHash: string,
  pendingMemberId: string
): boolean => Boolean(
  activeInvite
  && activeInvite.tokenHash === tokenHash
  && activeInvite.pendingMemberId === pendingMemberId
);

export const canRemovePendingMember = (
  activeInvite: MemberData | undefined,
  tokenHash: string,
  pendingMemberId: string
): boolean => !activeInvite
  || activeInviteMatches(activeInvite, tokenHash, pendingMemberId)
  || activeInvite.pendingMemberId !== pendingMemberId;

export const isAssociatedPendingMember = (
  member: MemberData | undefined,
  pendingMemberId: string,
  email: string
): boolean => Boolean(
  member
  && member.id === pendingMemberId
  && member.status === 'pending'
  && member.role === 'parent'
  && typeof member.email === 'string'
  && normalizeEmail(member.email) === email
);

export const removeAssociatedPendingMember = (
  members: MemberData[],
  pendingMemberId: string,
  email: string
): { members: MemberData[]; removed: boolean } => {
  let removed = false;
  const remaining = members.filter(member => {
    if (!isAssociatedPendingMember(member, pendingMemberId, email)) return true;
    removed = true;
    return false;
  });
  return { members: remaining, removed };
};

const cleanupInvite = async (tokenHash: string, now: Timestamp): Promise<boolean> => {
  const inviteRef = adminDb.doc(`familyInvites/${tokenHash}`);

  return adminDb.runTransaction(async transaction => {
    const inviteSnap = await transaction.get(inviteRef);
    if (!inviteSnap.exists) return false;

    const expiresAt = inviteSnap.get('expiresAt');
    if (!(expiresAt instanceof Timestamp) || expiresAt.toMillis() > now.toMillis()) return false;

    const status = String(inviteSnap.get('status') || '');
    // Only pending is an authorizing state in the invitation routes. Once an
    // invite in any other state expires, remove its token record without
    // modifying membership state retained after acceptance.
    if (status !== 'pending') {
      transaction.delete(inviteRef);
      return true;
    }

    const familyId = String(inviteSnap.get('familyId') || '');
    const pendingMemberId = String(inviteSnap.get('pendingMemberId') || '');
    const emailValue = String(inviteSnap.get('email') || '');
    if (!familyId || !pendingMemberId || !emailValue) {
      transaction.delete(inviteRef);
      return true;
    }

    const email = normalizeEmail(emailValue);
    const familyRef = adminDb.doc(`families/${familyId}`);
    const memberRef = familyRef.collection('members').doc(pendingMemberId);
    const activeInviteRef = adminDb.doc(`activeFamilyInvites/${sha256(`${familyId}\0${email}`)}`);
    const [activeSnap, familySnap, memberSnap] = await Promise.all([
      transaction.get(activeInviteRef),
      transaction.get(familyRef),
      transaction.get(memberRef),
    ]);

    const activeData = activeSnap.exists ? activeSnap.data() : undefined;
    if (activeInviteMatches(activeData, tokenHash, pendingMemberId)) {
      transaction.delete(activeInviteRef);
    }

    // If a newer active pointer deliberately reuses this pending member ID,
    // leave both representations alone; only the stale global token is removed.
    if (canRemovePendingMember(activeData, tokenHash, pendingMemberId)) {
      const normalizedMember = memberSnap.exists
        ? { id: memberSnap.id, ...memberSnap.data() }
        : undefined;
      if (isAssociatedPendingMember(normalizedMember, pendingMemberId, email)) {
        transaction.delete(memberRef);
      }
    }

    if (familySnap.exists && canRemovePendingMember(activeData, tokenHash, pendingMemberId)) {
      const rootMembers = Array.isArray(familySnap.get('members'))
        ? familySnap.get('members') as MemberData[]
        : [];
      const result = removeAssociatedPendingMember(rootMembers, pendingMemberId, email);
      if (result.removed) {
        const cleanedMembers = result.members.map(cleanMember);
        transaction.update(familyRef, {
          members: cleanedMembers,
          memberEmails: Array.from(new Set(cleanedMembers
            .map(member => member.email ? normalizeEmail(member.email) : '')
            .filter(Boolean))),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    transaction.delete(inviteRef);
    return true;
  });
};

export const cleanupExpiredInvitationBatch = async (
  now = Timestamp.now(),
  limit = CLEANUP_BATCH_SIZE
): Promise<number> => {
  const expired = await adminDb.collection('familyInvites')
    .where('expiresAt', '<=', now)
    .orderBy('expiresAt')
    .limit(Math.min(Math.max(limit, 1), CLEANUP_BATCH_SIZE))
    .get();

  let removed = 0;
  for (const invite of expired.docs) {
    if (await cleanupInvite(invite.id, now)) removed += 1;
  }
  return removed;
};

// Runs hourly so expired invite identities do not linger for long. Each run is
// intentionally capped; a backlog drains over subsequent invocations.
export const cleanupExpiredInvitations = onSchedule({
  schedule: 'every 1 hours',
  region: config.region,
  timeoutSeconds: 300,
  memory: '256MiB',
}, async () => {
  const removed = await cleanupExpiredInvitationBatch();
  console.log('Expired invitation cleanup completed.', { removed, batchLimit: CLEANUP_BATCH_SIZE });
});
