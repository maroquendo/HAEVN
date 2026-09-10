import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type ErrorRequestHandler } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { z } from 'zod';
import { adminAuth, adminDb } from '../admin';
import { authorizedFamily, validRecordId } from '../dataAccess';
import { asyncRoute, HttpError } from '../http';
import { FieldValue, Timestamp } from '../postgres';

/** Mount at /internal/media; the public reverse proxy must also deny /internal/. */
const router = Router();
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const claimsSchema = z.object({
  role: z.enum(['parent', 'child']).optional(), childId: identifier.optional(),
  familyId: identifier.optional(), familyIds: z.array(identifier).max(20).optional(),
  credentialVersion: z.number().int().safe().min(1).optional(), email_verified: z.boolean().optional(),
});
const principalSchema = z.object({
  uid: identifier, email: z.string().max(320).nullable().optional(), claims: claimsSchema,
}).strict();
const familySchema = z.object({ principal: principalSchema, familyId: identifier.optional() }).strict();
const contentSchema = z.object({ familyId: identifier, contentGeneration: z.number().int().safe().min(0) }).strict();
const videoSchema = z.object({
  principal: principalSchema, familyId: identifier,
  videoId: z.string().min(1).max(180).regex(/^[A-Za-z0-9_-]+$/),
  mediaReference: z.string().regex(/^[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,160}\.mp4$/),
}).strict();
const quotaSchema = z.object({ principal: principalSchema, familyId: identifier, operation: z.enum(['extract', 'download']) }).strict();
type Principal = z.infer<typeof principalSchema>;

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'Invalid private media request.', 'invalid_media_request');
  return result.data;
};
const tokenFor = (principal: Principal): DecodedIdToken => ({
  ...principal.claims, uid: principal.uid, sub: principal.uid,
  ...(principal.email ? { email: principal.email } : {}),
} as DecodedIdToken);

router.use((request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  const secret = process.env.MEDIA_INTERNAL_API_SECRET || '';
  if (Buffer.byteLength(secret) < 32) {
    next(new HttpError(503, 'Private media authorization is unavailable.', 'media_control_unavailable'));
    return;
  }
  const supplied = request.header('x-haevn-internal-secret') || '';
  if (!supplied || supplied.length > 4096 || !timingSafeEqual(
    createHash('sha256').update(secret).digest(), createHash('sha256').update(supplied).digest(),
  )) {
    next(new HttpError(401, 'Private service authentication is required.', 'internal_auth_required'));
    return;
  }
  next();
});

const familyGeneration = (family: { exists: boolean; get: (field: string) => any }, expected?: number): number => {
  if (!family.exists || family.get('deletionPending') === true || family.get('contentResetInProgress') === true) {
    throw new HttpError(409, 'Family content changed or is being reset.', 'family_content_changed');
  }
  const generation = family.get('contentGeneration') ?? 0;
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new HttpError(503, 'Family content validation is unavailable.', 'invalid_content_generation');
  }
  if (expected !== undefined && generation !== expected) {
    throw new HttpError(409, 'Family content changed or is being reset.', 'family_content_changed');
  }
  return generation;
};

router.post('/verify-session', asyncRoute(async (request, response) => {
  const { token } = parse(z.object({ token: z.string().min(1).max(16_384) }).strict(), request.body);
  let decoded: DecodedIdToken;
  try { decoded = await adminAuth.verifyIdToken(token, true); }
  catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('auth/')) {
      throw new HttpError(401, 'The sign-in session is invalid or expired.', 'invalid_auth_token');
    }
    throw new HttpError(503, 'Session verification is unavailable.', 'media_control_unavailable');
  }
  const principal = parse(principalSchema, { uid: decoded.uid, email: decoded.email ?? null, claims: decoded });
  response.json({ principal });
}));

router.post('/family', asyncRoute(async (request, response) => {
  const input = parse(familySchema, request.body);
  const token = tokenFor(input.principal);
  const familyId = await adminDb.runTransaction(async transaction => {
    let id = input.familyId;
    if (!id && token.role === 'child') id = token.familyId;
    if (!id) {
      const mapping = await transaction.get(adminDb.doc(`users/${token.uid}`));
      if (mapping.exists) {
        if (mapping.get('role') !== 'parent' || !validRecordId(mapping.get('familyId'), 128)) {
          throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
        }
        id = mapping.get('familyId');
      } else {
        // A newly bootstrapped owner's deterministic family is a narrow fallback;
        // normalized member authorization below remains authoritative.
        id = `family_${token.uid}`;
      }
    }
    if (!validRecordId(id, 128)) throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
    await authorizedFamily(transaction, token, id);
    return id;
  });
  response.json({ familyId });
}));

router.post('/content-state', asyncRoute(async (request, response) => {
  const input = parse(contentSchema, request.body);
  const contentGeneration = await adminDb.runTransaction(async transaction => {
    const family = await transaction.get(adminDb.doc(`families/${input.familyId}`));
    return familyGeneration(family, input.contentGeneration);
  });
  response.json({ contentGeneration });
}));

router.post('/video-access', asyncRoute(async (request, response) => {
  const input = parse(videoSchema, request.body);
  const token = tokenFor(input.principal);
  await adminDb.runTransaction(async transaction => {
    const access = await authorizedFamily(transaction, token, input.familyId);
    const generation = familyGeneration(access.family);
    const video = await transaction.get(adminDb.doc(`families/${input.familyId}/videos/${input.videoId}`));
    if (!video.exists) throw new HttpError(404, 'Saved video not found.', 'video_not_found');
    const recipients = video.get('recipientIds');
    if (!input.mediaReference.startsWith(`${input.familyId}/`) || video.get('mediaReference') !== input.mediaReference
      || (access.child && (!Array.isArray(recipients) || !recipients.includes(access.memberId)))) {
      throw new HttpError(403, 'This video is not assigned to the active profile.', 'video_access_denied');
    }
    const savedGeneration = video.get('contentGeneration') ?? 0;
    if (!Number.isSafeInteger(savedGeneration) || savedGeneration !== generation) {
      throw new HttpError(409, 'Family content changed or is being reset.', 'family_content_changed');
    }
  });
  response.json({ allowed: true });
}));

export const mediaQuotaDocumentId = (operation: string, scopeType: string, scopeValue: string): string =>
  createHash('sha256').update(`haevn-media-quota:v1\0${operation}\0${scopeType}\0${scopeValue}`).digest('hex');

const quotaInteger = (name: string, fallback: number, minimum = 1): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new HttpError(503, 'Media quota configuration is unavailable.', 'invalid_media_quota');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) throw new HttpError(503, 'Media quota configuration is unavailable.', 'invalid_media_quota');
  return value;
};

router.post('/consume-quota', asyncRoute(async (request, response) => {
  const input = parse(quotaSchema, request.body);
  const token = tokenFor(input.principal);
  if (token.role === 'child') throw new HttpError(403, 'Only a parent can process new media.', 'parent_required');
  const prefix = `MEDIA_${input.operation.toUpperCase()}`;
  const policy = input.operation === 'extract'
    ? { userLimit: 60, familyLimit: 240, windowSeconds: 3600 }
    : { userLimit: 12, familyLimit: 48, windowSeconds: 86400 };
  const windowSeconds = quotaInteger(`${prefix}_QUOTA_WINDOW_SECONDS`, policy.windowSeconds, 60);
  const scopes = [
    { type: 'user', value: token.uid, limit: quotaInteger(`${prefix}_USER_QUOTA_LIMIT`, policy.userLimit) },
    { type: 'family', value: input.familyId, limit: quotaInteger(`${prefix}_FAMILY_QUOTA_LIMIT`, policy.familyLimit) },
  ];
  await adminDb.runTransaction(async transaction => {
    const access = await authorizedFamily(transaction, token, input.familyId);
    familyGeneration(access.family);
    const references = scopes.map(scope => adminDb.doc(`apiRateLimits/${mediaQuotaDocumentId(input.operation, scope.type, scope.value)}`));
    const snapshots = await Promise.all(references.map(reference => transaction.get(reference)));
    const now = Date.now();
    const states = snapshots.map(snapshot => {
      if (!snapshot.exists) return { count: 0, windowStartedAt: Timestamp.fromMillis(now) };
      const count = snapshot.get('count');
      const timestamp = snapshot.get('windowStartedAt');
      if (!Number.isSafeInteger(count) || count < 0 || !(timestamp instanceof Timestamp)
        || !Number.isFinite(timestamp.toMillis()) || timestamp.toMillis() - now > 60_000) {
        throw new HttpError(503, 'Durable media quota state is unavailable.', 'invalid_media_quota');
      }
      return now - timestamp.toMillis() >= windowSeconds * 1000
        ? { count: 0, windowStartedAt: Timestamp.fromMillis(now) }
        : { count, windowStartedAt: timestamp };
    });
    const blocked = states.flatMap((state, index) => state.count >= scopes[index].limit
      ? [Math.max(1, Math.ceil(windowSeconds - Math.max(0, now - state.windowStartedAt.toMillis()) / 1000))] : []);
    if (blocked.length) {
      throw new HttpError(429, 'Media processing has reached its temporary usage limit.', 'media_quota_exceeded', {
        retryAfterSeconds: Math.max(...blocked),
      });
    }
    states.forEach((state, index) => transaction.set(references[index], {
      count: state.count + 1, windowStartedAt: state.windowStartedAt,
      expiresAt: Timestamp.fromMillis(now + windowSeconds * 2000), operation: input.operation,
      scopeType: scopes[index].type, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true }));
  });
  response.json({ consumed: true });
}));

router.post('/health', asyncRoute(async (_request, response) => {
  await adminDb.doc('systemState/readiness').get();
  response.json({ ready: true });
}));

const privateErrorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  const known = error instanceof HttpError;
  const status = known ? error.status : 503;
  const retryAfterSeconds = known && status === 429
    ? Number((error.details as { retryAfterSeconds?: unknown })?.retryAfterSeconds) : undefined;
  if (retryAfterSeconds) response.setHeader('Retry-After', String(retryAfterSeconds));
  // Database/auth failures can include private query details. Never expose or log
  // the original exception, token or principal on this trusted control surface.
  response.status(status).json({
    error: known ? error.message : 'Private media authorization is unavailable.',
    code: known ? error.code : 'media_control_unavailable',
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  });
};
router.use(privateErrorHandler);

export default router;
