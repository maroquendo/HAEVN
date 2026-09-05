import { ApiError, apiFetch } from './apiClient';
import { Family } from '../types';
import { buildPublicAppUrl } from './appUrl';

const DEFAULT_INVITATION_TTL_HOURS = 72;
const MAX_INVITATION_TTL_HOURS = 168;

export type InvitationDeliveryStatus = 'sent' | 'pending' | 'failed';

export interface FamilyInvitationRequest {
  familyId: string;
  email: string;
  familyName: string;
  name?: string;
  relationship?: string;
  expiresInHours?: number;
}

export interface InvitationDeliveryResult {
  invitationId?: string;
  inviteUrl?: string;
  expiresAt?: string;
  deliveryStatus: InvitationDeliveryStatus | 'backend-unavailable';
  /** Present only when automatic delivery was unavailable. */
  mailtoUrl?: string;
}

interface InvitationApiResponse {
  invitationId: string;
  inviteUrl: string;
  expiresAt: string;
  deliveryStatus: InvitationDeliveryStatus;
}

export interface InvitationPreview {
  familyName: string;
  email: string;
  relationship: string;
  expiresAt: string;
}

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

const isBackendUnavailable = (error: unknown): boolean => {
  if (error instanceof ApiError) {
    return error.status === 408 || error.status >= 500;
  }
  return error instanceof TypeError;
};

const validateExpiration = (expiresAt: string): void => {
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new Error('The invitation service returned an invalid expiration time.');
  }
};

/**
 * Creates an expiring invitation on the backend and asks it to deliver the
 * invitation email. The backend owns token generation and validation; the
 * browser never creates a trusted invitation token.
 */
export const sendFamilyInvitation = async (
  request: FamilyInvitationRequest
): Promise<InvitationDeliveryResult> => {
  const email = normalizeEmail(request.email);
  if (!request.familyId.trim() || !request.familyName.trim() || !email) {
    throw new Error('Family, family name, and email are required to send an invitation.');
  }

  const requestedTtl = request.expiresInHours ?? DEFAULT_INVITATION_TTL_HOURS;
  const expiresInHours = Math.max(1, Math.min(MAX_INVITATION_TTL_HOURS, Math.round(requestedTtl)));

  try {
    const response = await apiFetch<InvitationApiResponse>('/api/invitations', {
      method: 'POST',
      body: JSON.stringify({
        familyId: request.familyId.trim(),
        email,
        familyName: request.familyName.trim(),
        name: request.name?.trim() || undefined,
        relationship: request.relationship?.trim() || undefined,
        expiresInHours,
      }),
    }, { auth: true });

    if (!response.invitationId || !response.inviteUrl || !response.expiresAt) {
      throw new Error('The invitation service returned an incomplete invitation.');
    }
    validateExpiration(response.expiresAt);

    return {
      invitationId: response.invitationId,
      inviteUrl: response.inviteUrl,
      expiresAt: response.expiresAt,
      deliveryStatus: response.deliveryStatus,
      mailtoUrl: response.deliveryStatus !== 'sent'
        ? getMailtoLink(email, request.familyName, response.inviteUrl)
        : undefined,
    };
  } catch (error) {
    if (!isBackendUnavailable(error)) throw error;

    // A network outage cannot safely mint an invitation in the browser. The
    // fallback therefore asks the recipient to coordinate with the owner
    // instead of creating an unsigned family-id link.
    return {
      deliveryStatus: 'backend-unavailable',
      mailtoUrl: getMailtoLink(email, request.familyName),
    };
  }
};

/** Build an acceptance URL from a server-issued opaque invitation token. */
export const generateTokenInviteLink = (token: string): string => {
  const normalizedToken = token.trim();
  if (!normalizedToken) throw new Error('An invitation token is required.');

  return buildPublicAppUrl('/', { invite_token: normalizedToken });
};

/** Load public, non-sensitive details before asking an adult to sign in. */
export const getFamilyInvitation = async (token: string): Promise<InvitationPreview> => {
  const normalizedToken = token.trim();
  if (!normalizedToken) throw new Error('An invitation token is required.');
  const response = await apiFetch<{ invitation: InvitationPreview }>(
    `/api/invitations/${encodeURIComponent(normalizedToken)}`,
    {},
    { auth: false }
  );
  validateExpiration(response.invitation.expiresAt);
  return response.invitation;
};

/** Exchange a single-use invite after the invited, email-verified adult signs in. */
export const acceptFamilyInvitation = async (
  token: string
): Promise<{ familyId: string; family: Family }> => {
  const normalizedToken = token.trim();
  if (!normalizedToken) throw new Error('An invitation token is required.');
  return apiFetch<{ familyId: string; family: Family }>(
    `/api/invitations/${encodeURIComponent(normalizedToken)}/accept`,
    { method: 'POST' },
    { auth: true }
  );
};

/** Revoke an invitation as its inviter or family owner. */
export const revokeFamilyInvitation = async (token: string): Promise<void> => {
  const normalizedToken = token.trim();
  if (!normalizedToken) throw new Error('An invitation token is required.');
  await apiFetch<unknown>(
    `/api/invitations/${encodeURIComponent(normalizedToken)}`,
    { method: 'DELETE' },
    { auth: true }
  );
};

export const getMailtoLink = (to: string, familyName: string, inviteLink?: string): string => {
  const subject = encodeURIComponent(`Join ${familyName} on HAEVN`);
  const bodyText = inviteLink
    ? `You have been invited to join the family "${familyName}" on HAEVN.\n\nUse this expiring invitation link:\n${inviteLink}`
    : `I tried to invite you to the family "${familyName}" on HAEVN, but secure invitation delivery is temporarily unavailable. Please contact me so I can resend the invitation.`;
  return `mailto:${normalizeEmail(to)}?subject=${subject}&body=${encodeURIComponent(bodyText)}`;
};
