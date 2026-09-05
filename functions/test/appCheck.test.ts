import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppCheckMiddleware } from '../src/appCheck';
import { HttpError } from '../src/http';

const requestWith = (method: string, token?: string): Request => ({
  method,
  header: vi.fn((name: string) => name.toLowerCase() === 'x-firebase-appcheck' ? token : undefined),
} as unknown as Request);

describe('Firebase App Check API middleware', () => {
  const response = {} as Response;
  let next: ReturnType<typeof vi.fn>;
  let verifyToken: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    next = vi.fn();
    verifyToken = vi.fn().mockResolvedValue({ appId: 'app-id', token: {} });
  });

  it('is a no-op while enforcement is disabled by default', async () => {
    await createAppCheckMiddleware(false, { verifyToken } as never)(
      requestWith('POST'), response, next as NextFunction
    );
    expect(verifyToken).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it('allows CORS preflight without a token when enforcement is enabled', async () => {
    await createAppCheckMiddleware(true, { verifyToken } as never)(
      requestWith('OPTIONS'), response, next as NextFunction
    );
    expect(verifyToken).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it('returns a structured 401 error when the token is missing', async () => {
    await createAppCheckMiddleware(true, { verifyToken } as never)(
      requestWith('POST'), response, next as NextFunction
    );
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 401, code: 'app_check_required' });
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('verifies a supplied token before allowing the request', async () => {
    await createAppCheckMiddleware(true, { verifyToken } as never)(
      requestWith('PATCH', ' valid-token '), response, next as NextFunction
    );
    expect(verifyToken).toHaveBeenCalledWith('valid-token');
    expect(next).toHaveBeenCalledWith();
  });

  it('returns a structured 401 error when verification fails', async () => {
    verifyToken.mockRejectedValue(new Error('expired'));
    await createAppCheckMiddleware(true, { verifyToken } as never)(
      requestWith('GET', 'expired-token'), response, next as NextFunction
    );
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_app_check_token' });
  });
});
