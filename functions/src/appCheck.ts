import type { NextFunction, Request, Response } from 'express';
import type { AppCheck } from 'firebase-admin/app-check';
import { adminAppCheck } from './admin';
import { HttpError } from './http';

type AppCheckVerifier = Pick<AppCheck, 'verifyToken'>;

/**
 * Gate the Express API with Firebase App Check when rollout is enabled.
 * Browser CORS preflights deliberately remain public and carry no token.
 */
export const createAppCheckMiddleware = (
  required: boolean,
  verifier: AppCheckVerifier = adminAppCheck
) => async (request: Request, _response: Response, next: NextFunction): Promise<void> => {
  if (!required || request.method.toUpperCase() === 'OPTIONS') {
    next();
    return;
  }

  const token = request.header('X-Firebase-AppCheck')?.trim();
  if (!token) {
    next(new HttpError(
      401,
      'A Firebase App Check token is required for this API.',
      'app_check_required'
    ));
    return;
  }

  try {
    await verifier.verifyToken(token);
    next();
  } catch {
    next(new HttpError(
      401,
      'The Firebase App Check token is invalid or expired.',
      'invalid_app_check_token'
    ));
  }
};
