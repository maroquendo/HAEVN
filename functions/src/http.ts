import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth, adminDb } from './admin';

export interface AuthenticatedRequest extends Request {
  authToken?: DecodedIdToken;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const asyncRoute = (
  handler: (request: AuthenticatedRequest, response: Response) => Promise<unknown>
) => (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
  Promise.resolve(handler(request, response)).catch(next);
};

export const optionalAuth = async (
  request: AuthenticatedRequest,
  _response: Response,
  next: NextFunction
): Promise<void> => {
  const header = request.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    next();
    return;
  }

  try {
    request.authToken = await adminAuth.verifyIdToken(header.slice('Bearer '.length), true);
    next();
  } catch (error: any) {
    if (typeof error?.code === 'string' && error.code.startsWith('auth/')) {
      next(new HttpError(401, 'Your session is invalid or expired.', 'invalid_auth_token'));
    } else {
      // A database outage must not look like revocation: clients retain their
      // bounded offline cache and retry verification when the service recovers.
      next(new HttpError(503, 'Sign-in verification is temporarily unavailable.', 'auth_unavailable'));
    }
  }
};

export const requireAuth = async (
  request: AuthenticatedRequest,
  response: Response,
  next: NextFunction
): Promise<void> => {
  await optionalAuth(request, response, error => {
    if (error) {
      next(error);
      return;
    }
    if (!request.authToken) {
      next(new HttpError(401, 'You must be signed in.', 'auth_required'));
      return;
    }
    next();
  });
};

export const requireFamilyParent = async (
  request: AuthenticatedRequest,
  familyId: string
): Promise<DecodedIdToken> => {
  const token = request.authToken;
  if (!token) throw new HttpError(401, 'You must be signed in.', 'auth_required');
  if (token.role === 'child') throw new HttpError(403, 'A parent account is required.', 'parent_required');

  const [memberSnap, familySnap] = await Promise.all([
    adminDb.doc(`families/${familyId}/members/${token.uid}`).get(),
    adminDb.doc(`families/${familyId}`).get(),
  ]);
  if (!familySnap.exists) {
    throw new HttpError(403, 'A parent account in this family is required.', 'parent_required');
  }
  if (familySnap.get('deletionPending') === true) {
    throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
  }
  if (
    memberSnap.exists
    && memberSnap.get('role') === 'parent'
    && memberSnap.get('status') === 'active'
    && memberSnap.get('suspended') !== true
  ) {
    return token;
  }

  // Embedded members are a temporary bridge for families that have not yet
  // completed the v2 migration. Once a family is normalized, allowing this
  // fallback would let a removed adult keep access through stale legacy data.
  const schemaMarker = familySnap.get('schemaVersion');
  const hasSchemaMarker = schemaMarker !== undefined && schemaMarker !== null;
  const validMarkerShape = typeof schemaMarker === 'number'
    || (typeof schemaMarker === 'string' && schemaMarker.trim().length > 0);
  const schemaVersion = hasSchemaMarker && validMarkerShape ? Number(schemaMarker) : 1;
  const requiresNormalizedMembership = hasSchemaMarker
    && (!validMarkerShape || !Number.isFinite(schemaVersion) || schemaVersion >= 2);
  if (requiresNormalizedMembership) {
    throw new HttpError(403, 'A parent account in this family is required.', 'parent_required');
  }
  const legacyMembers = familySnap.get('members') as Array<Record<string, unknown>> | undefined;
  const legacyMatch = legacyMembers?.some(member =>
    member.id === token.uid
    && member.role === 'parent'
    && member.status === 'active'
    && member.suspended !== true
  );
  if (!legacyMatch) {
    throw new HttpError(403, 'A parent account in this family is required.', 'parent_required');
  }

  return token;
};

export const requireFamilyMember = async (
  request: AuthenticatedRequest,
  familyId: string
): Promise<DecodedIdToken> => {
  const token = request.authToken;
  if (!token) throw new HttpError(401, 'You must be signed in.', 'auth_required');

  const familySnap = await adminDb.doc(`families/${familyId}`).get();
  if (!familySnap.exists) {
    throw new HttpError(403, 'You are not a member of this family.', 'family_membership_required');
  }
  if (familySnap.get('deletionPending') === true) {
    throw new HttpError(409, 'This family is being permanently deleted.', 'family_deletion_pending');
  }

  if (token.role === 'child') {
    if (token.familyId !== familyId) {
      throw new HttpError(403, 'You are not a member of this family.', 'family_membership_required');
    }
    const childId = typeof token.childId === 'string' ? token.childId : '';
    if (!childId || childId.includes('/') || !Number.isSafeInteger(token.credentialVersion) || token.credentialVersion < 1) {
      throw new HttpError(401, 'This child session is no longer active.', 'child_session_revoked');
    }
    const member = await adminDb.doc(`families/${familyId}/members/${childId}`).get();
    if (!member.exists || member.get('role') !== 'child' || member.get('suspended') === true || member.get('status') !== 'active') {
      throw new HttpError(401, 'This child session is no longer active.', 'child_session_revoked');
    }
    if (member.get('credentialVersion') !== token.credentialVersion) {
      throw new HttpError(401, 'This child session has been replaced.', 'child_session_revoked');
    }
    return token;
  }

  const memberSnap = await adminDb.doc(`families/${familyId}/members/${token.uid}`).get();
  if (
    !memberSnap.exists
    || memberSnap.get('role') !== 'parent'
    || memberSnap.get('status') !== 'active'
    || memberSnap.get('suspended') === true
  ) {
    throw new HttpError(403, 'You are not a member of this family.', 'family_membership_required');
  }
  return token;
};

export const errorHandler = (
  error: unknown,
  _request: Request,
  response: Response,
  _next: NextFunction
): void => {
  if (error instanceof HttpError) {
    response.status(error.status).json({
      error: error.message,
      code: error.code,
      details: error.details,
    });
    return;
  }

  console.error('Unhandled API error', error);
  response.status(500).json({
    error: 'The service could not complete the request.',
    code: 'internal_error',
  });
};
