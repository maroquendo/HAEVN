import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminDb } from '../admin';
import { config } from '../config';
import { cleanMember, loadFamily, parentFromToken } from '../family';
import { asyncRoute, HttpError, requireAuth, requireFamilyParent } from '../http';
import { consumeFixedWindowQuotas, normalizeEmail, secureToken, sha256 } from '../security';

const router = Router();

const escapeHtml = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#039;');

const sendInvite = async (input: {
  to: string;
  familyName: string;
  inviterName: string;
  inviteUrl: string;
  relationship?: string;
}): Promise<'sent' | 'pending' | 'failed'> => {
  const apiKey = config.resendApiKey();
  if (!apiKey) return 'pending';

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [input.to],
        subject: `Join ${input.familyName} on HAEVN`,
        html: `<p>${escapeHtml(input.inviterName)} invited you to join <strong>${escapeHtml(input.familyName)}</strong>${input.relationship ? ` as ${escapeHtml(input.relationship)}` : ''}.</p><p><a href="${escapeHtml(input.inviteUrl)}">Accept your HAEVN invitation</a></p><p>This invitation expires automatically.</p>`,
      }),
    });
    return response.ok ? 'sent' : 'failed';
  } catch (error) {
    console.error('Invitation delivery failed', error);
    return 'failed';
  }
};

router.post('/api/invitations', requireAuth, asyncRoute(async (request, response) => {
  const parsed = z.object({
    familyId: z.string().min(1).max(160),
    email: z.email(),
    familyName: z.string().trim().min(1).max(120).optional(),
    relationship: z.string().trim().max(50).optional(),
    name: z.string().trim().max(100).optional(),
    expiresInHours: z.number().int().min(1).max(168).default(72),
  }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Enter a valid invitation email.', 'invalid_request');

  const token = await requireFamilyParent(request, parsed.data.familyId);
  await consumeFixedWindowQuotas([
    { scope: `invite:user:${parsed.data.familyId}:${token.uid}`, limit: 10, windowMs: 60 * 60 * 1000 },
    { scope: `invite:family:${parsed.data.familyId}`, limit: 40, windowMs: 24 * 60 * 60 * 1000 },
  ]);
  const family = await loadFamily(parsed.data.familyId);
  if (!family) throw new HttpError(404, 'Family not found.', 'family_not_found');
  const email = normalizeEmail(parsed.data.email);
  const existingMembers = family.members as Array<Record<string, unknown>>;
  if (existingMembers.some(member => member.email && normalizeEmail(String(member.email)) === email && member.status === 'active')) {
    throw new HttpError(409, 'That email already belongs to this family.', 'already_a_member');
  }

  const rawToken = secureToken();
  const tokenHash = sha256(rawToken);
  const invitationId = `invite_${randomUUID()}`;
  const pendingMemberId = invitationId;
  const expiresAt = Timestamp.fromMillis(Date.now() + parsed.data.expiresInHours * 60 * 60 * 1000);
  const displayName = parsed.data.name || email.split('@')[0];
  const pendingMember = cleanMember({
    id: pendingMemberId,
    name: displayName,
    avatarUrl: '/apple-touch-icon.png',
    role: 'parent',
    status: 'pending',
    email,
    relationship: parsed.data.relationship || 'Parent',
  });
  const familyRef = adminDb.doc(`families/${parsed.data.familyId}`);
  const activeInviteRef = adminDb.doc(`activeFamilyInvites/${sha256(`${parsed.data.familyId}\0${email}`)}`);

  await adminDb.runTransaction(async transaction => {
    const [familySnap, activeInviteSnap] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(activeInviteRef),
    ]);
    if (!familySnap.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    if (familySnap.get('deletionPending') === true) {
      throw new HttpError(410, 'This family is no longer accepting invitations.', 'family_deletion_pending');
    }
    const members = (familySnap.get('members') || []) as Array<Record<string, unknown>>;
    if (members.some(member => member.email && normalizeEmail(String(member.email)) === email && member.status === 'active')) {
      throw new HttpError(409, 'That email already belongs to this family.', 'already_a_member');
    }
    const replaced = members.filter(member =>
      !member.email || normalizeEmail(String(member.email)) !== email
    );
    const previousTokenHash = String(activeInviteSnap.get('tokenHash') || '');
    const previousPendingMemberId = String(activeInviteSnap.get('pendingMemberId') || '');
    if (previousTokenHash && previousTokenHash !== tokenHash) {
      transaction.set(adminDb.doc(`familyInvites/${previousTokenHash}`), {
        status: 'superseded',
        supersededAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      if (previousPendingMemberId) {
        transaction.delete(familyRef.collection('members').doc(previousPendingMemberId));
      }
    }
    transaction.create(adminDb.doc(`familyInvites/${tokenHash}`), {
      invitationId,
      tokenHash,
      familyId: parsed.data.familyId,
      email,
      pendingMemberId,
      role: 'parent',
      relationship: pendingMember.relationship,
      displayName,
      status: 'pending',
      createdBy: token.uid,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt,
    });
    transaction.set(activeInviteRef, {
      tokenHash,
      familyId: parsed.data.familyId,
      email,
      pendingMemberId,
      expiresAt,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.set(familyRef.collection('members').doc(pendingMemberId), {
      ...pendingMember,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: [...replaced, pendingMember].map(cleanMember),
      memberEmails: Array.from(new Set([
        ...((familySnap.get('memberEmails') || []) as string[]).map(normalizeEmail),
        email,
      ])),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  const inviteUrl = `${config.appBaseUrl}/?invite_token=${encodeURIComponent(rawToken)}`;
  const deliveryStatus = await sendInvite({
    to: email,
    familyName: String(family.name || parsed.data.familyName || 'your family'),
    inviterName: token.name || token.email || 'A family member',
    inviteUrl,
    relationship: parsed.data.relationship,
  });

  response.status(201).json({
    invitationId,
    inviteUrl,
    expiresAt: expiresAt.toDate().toISOString(),
    deliveryStatus,
  });
}));

router.get('/api/invitations/:token', asyncRoute(async (request, response) => {
  const rawToken = String(request.params.token || '');
  if (rawToken.length < 20) throw new HttpError(404, 'Invitation not found.', 'invite_not_found');
  const snap = await adminDb.doc(`familyInvites/${sha256(rawToken)}`).get();
  if (!snap.exists || snap.get('status') !== 'pending') {
    throw new HttpError(404, 'Invitation not found.', 'invite_not_found');
  }
  const expiresAt = snap.get('expiresAt') as Timestamp;
  if (!expiresAt || expiresAt.toMillis() <= Date.now()) {
    throw new HttpError(410, 'This invitation has expired.', 'invite_expired');
  }
  const family = await loadFamily(String(snap.get('familyId')));
  response.json({
    invitation: {
      familyName: String(family?.name || 'HAEVN family'),
      email: String(snap.get('email')),
      relationship: snap.get('relationship') || 'Parent',
      expiresAt: expiresAt.toDate().toISOString(),
    },
  });
}));

router.post('/api/invitations/:token/accept', requireAuth, asyncRoute(async (request, response) => {
  const authToken = request.authToken!;
  if (authToken.role === 'child') throw new HttpError(403, 'Child accounts cannot accept adult invitations.', 'parent_required');
  if (!authToken.email || authToken.email_verified !== true) {
    throw new HttpError(403, 'Verify your email address before accepting this invitation.', 'email_verification_required');
  }

  const rawToken = String(request.params.token || '');
  const inviteRef = adminDb.doc(`familyInvites/${sha256(rawToken)}`);
  const userRef = adminDb.doc(`users/${authToken.uid}`);

  let familyId = '';
  await adminDb.runTransaction(async transaction => {
    const inviteSnap = await transaction.get(inviteRef);
    if (!inviteSnap.exists || inviteSnap.get('status') !== 'pending') {
      throw new HttpError(404, 'Invitation not found.', 'invite_not_found');
    }
    const expiresAt = inviteSnap.get('expiresAt') as Timestamp;
    if (!expiresAt || expiresAt.toMillis() <= Date.now()) {
      throw new HttpError(410, 'This invitation has expired.', 'invite_expired');
    }
    const expectedEmail = normalizeEmail(String(inviteSnap.get('email')));
    if (normalizeEmail(authToken.email!) !== expectedEmail) {
      throw new HttpError(403, 'Sign in with the email address that was invited.', 'invite_email_mismatch');
    }

    familyId = String(inviteSnap.get('familyId'));
    const familyRef = adminDb.doc(`families/${familyId}`);
    const activeInviteRef = adminDb.doc(`activeFamilyInvites/${sha256(`${familyId}\0${expectedEmail}`)}`);
    const [familySnap, activeInviteSnap, userSnap, deletionMarker] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(activeInviteRef),
      transaction.get(userRef),
      transaction.get(adminDb.doc(`accountDeletionRequests/${authToken.uid}`)),
    ]);
    if (deletionMarker.exists) {
      throw new HttpError(409, 'Finish the pending account deletion before joining a family.', 'account_deletion_pending');
    }
    if (!familySnap.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    if (familySnap.get('deletionPending') === true) {
      throw new HttpError(410, 'This family is no longer accepting invitations.', 'family_deletion_pending');
    }
    if (userSnap.exists && userSnap.get('familyId')) {
      throw new HttpError(409, 'This account already belongs to a family.', 'already_has_family');
    }
    if (!activeInviteSnap.exists || activeInviteSnap.get('tokenHash') !== sha256(rawToken)) {
      throw new HttpError(410, 'This invitation was replaced by a newer one.', 'invite_superseded');
    }
    const pendingMemberId = String(inviteSnap.get('pendingMemberId'));
    const currentMembers = (familySnap.get('members') || []) as Array<Record<string, unknown>>;
    const tokenMember = parentFromToken(authToken, String(inviteSnap.get('displayName') || ''));
    const member = cleanMember({
      ...tokenMember,
      relationship: inviteSnap.get('relationship') || 'Parent',
    });
    const sharingRules = { ...(familySnap.get('sharingRules') || {}) } as Record<string, string[]>;
    if (sharingRules[pendingMemberId]) {
      sharingRules[authToken.uid] = sharingRules[pendingMemberId];
      delete sharingRules[pendingMemberId];
    }

    transaction.delete(familyRef.collection('members').doc(pendingMemberId));
    transaction.set(familyRef.collection('members').doc(authToken.uid), {
      ...member,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(userRef, {
      familyId,
      memberId: authToken.uid,
      role: 'parent',
      email: expectedEmail,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(familyRef, {
      members: [...currentMembers.filter(item => item.id !== pendingMemberId && item.id !== authToken.uid), member].map(cleanMember),
      sharingRules,
      schemaVersion: 2,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(inviteRef, {
      status: 'accepted',
      acceptedBy: authToken.uid,
      acceptedAt: FieldValue.serverTimestamp(),
    });
    transaction.delete(activeInviteRef);
  });

  response.json({ familyId, family: await loadFamily(familyId) });
}));

router.delete('/api/invitations/:token', requireAuth, asyncRoute(async (request, response) => {
  const rawToken = String(request.params.token || '');
  const inviteRef = adminDb.doc(`familyInvites/${sha256(rawToken)}`);
  const inviteSnap = await inviteRef.get();
  if (!inviteSnap.exists) throw new HttpError(404, 'Invitation not found.', 'invite_not_found');
  const familyId = String(inviteSnap.get('familyId'));
  const parent = await requireFamilyParent(request, familyId);
  if (parent.uid !== inviteSnap.get('createdBy')) {
    const family = await adminDb.doc(`families/${familyId}`).get();
    if (family.get('ownerId') !== parent.uid) throw new HttpError(403, 'Only the inviter or owner can revoke this invite.', 'owner_required');
  }
  const email = normalizeEmail(String(inviteSnap.get('email') || ''));
  const pendingMemberId = String(inviteSnap.get('pendingMemberId') || '');
  const activeInviteRef = adminDb.doc(`activeFamilyInvites/${sha256(`${familyId}\0${email}`)}`);
  const familyRef = adminDb.doc(`families/${familyId}`);
  await adminDb.runTransaction(async transaction => {
    const [activeInvite, familySnap] = await Promise.all([
      transaction.get(activeInviteRef),
      transaction.get(familyRef),
    ]);
    transaction.set(inviteRef, { status: 'revoked', revokedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (activeInvite.exists && activeInvite.get('tokenHash') === sha256(rawToken)) {
      transaction.delete(activeInviteRef);
    }
    if (pendingMemberId) transaction.delete(familyRef.collection('members').doc(pendingMemberId));
    if (familySnap.exists) {
      const nextMembers = ((familySnap.get('members') || []) as Array<Record<string, unknown>>)
        .filter(member => member.id !== pendingMemberId)
        .map(cleanMember);
      transaction.update(familyRef, {
        members: nextMembers,
        memberEmails: nextMembers
          .map(member => member.email ? normalizeEmail(member.email) : '')
          .filter(Boolean),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
  response.status(204).send();
}));

export default router;
