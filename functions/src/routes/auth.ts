import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { asyncRoute, HttpError, requireFamilyMember } from '../http';
import { authAvailability, authBaseUrl, exchangeChildToken, getLocalAuth, localAdminAuth, publicAuthUser } from '../localAuth';
import { consumeFixedWindowQuotas, requestNetworkAddress } from '../security';

const router = Router();
const email = z.string().trim().email().max(254).refine(value => !value.toLowerCase().endsWith('@children.haevn.invalid'));
const password = z.string().min(8).max(128);

const headersFor = (request: Request): Headers => {
  const headers = new Headers();
  for (const key of ['authorization', 'cookie', 'origin', 'user-agent']) {
    const value = request.header(key);
    if (value) headers.set(key, value);
  }
  // Express has already resolved the one trusted proxy hop. Never forward a
  // caller-supplied forwarding header to Better Auth's rate limiter.
  headers.set('x-haevn-client-ip', request.ip || request.socket.remoteAddress || 'unknown');
  return headers;
};

const forward = async (request: Request, path: string, body?: Record<string, unknown>): Promise<globalThis.Response> => {
  const headers = headersFor(request);
  if (body) headers.set('Content-Type', 'application/json');
  return (await getLocalAuth()).handler(new globalThis.Request(`${authBaseUrl()}/api/auth${path}`, {
    method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}),
  }));
};

const sendResponse = async (result: globalThis.Response, response: Response): Promise<void> => {
  for (const key of ['content-type', 'location', 'retry-after']) {
    const value = result.headers.get(key);
    if (value) response.setHeader(key, value);
  }
  const cookies = result.headers.getSetCookie();
  if (cookies.length) response.setHeader('Set-Cookie', cookies);
  response.status(result.status).send(await result.text());
};

const sendSessionResponse = async (result: globalThis.Response, response: Response): Promise<void> => {
  if (!result.ok) { await sendResponse(result, response); return; }
  const payload = await result.json() as Record<string, any>;
  if (payload.token) payload.claims = await localAdminAuth.verifyIdToken(payload.token);
  const cookies = result.headers.getSetCookie();
  if (cookies.length) response.setHeader('Set-Cookie', cookies);
  response.status(result.status).json(payload);
};

const parsedBody = <T>(schema: z.ZodType<T>, request: Request): T => {
  const parsed = schema.safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Check the details and try again.', 'invalid_auth_request');
  return parsed.data;
};

router.get('/api/auth/config', (_request, response) => { response.json(authAvailability()); });

router.post('/api/auth/register', asyncRoute(async (request, response) => {
  const body = parsedBody(z.object({ email, password, name: z.string().trim().min(1).max(100) }), request);
  await sendSessionResponse(await forward(request, '/sign-up/email', { ...body, email: body.email.toLowerCase() }), response);
}));

router.post('/api/auth/login', asyncRoute(async (request, response) => {
  const body = parsedBody(z.object({ email, password: z.string().min(1).max(128) }), request);
  await sendSessionResponse(await forward(request, '/sign-in/email', { ...body, email: body.email.toLowerCase() }), response);
}));

router.get('/api/auth/session', asyncRoute(async (request, response) => {
  const token = request.header('authorization')?.replace(/^Bearer /, '');
  if (!token) throw new HttpError(401, 'You must be signed in.', 'auth_required');
  try {
    const claims = await localAdminAuth.verifyIdToken(token);
    if (claims.role === 'child') await requireFamilyMember({ ...request, authToken: claims } as any, String(claims.familyId));
    response.json({ user: publicAuthUser(await localAdminAuth.getUser(claims.uid)), claims });
  } catch (error: any) {
    if (error instanceof HttpError) throw error;
    if (typeof error?.code === 'string' && error.code.startsWith('auth/')) {
      throw new HttpError(401, 'Your session is invalid or expired.', 'invalid_auth_token');
    }
    throw new HttpError(503, 'Sign-in verification is temporarily unavailable. Please try again.', 'auth_unavailable');
  }
}));

router.post('/api/auth/logout', asyncRoute(async (request, response) => {
  await sendResponse(await forward(request, '/sign-out', {}), response);
}));

router.post('/api/auth/child-exchange', asyncRoute(async (request, response) => {
  const body = parsedBody(z.object({ token: z.string().length(43) }), request);
  try {
    const result = await exchangeChildToken(body.token, async claims => {
      await requireFamilyMember({ ...request, authToken: claims } as any, String(claims.familyId));
    });
    response.json(result);
  } catch { throw new HttpError(401, 'The child sign-in expired. Enter the name and PIN again.', 'invalid_child_exchange'); }
}));

router.post('/api/auth/request-password-reset', asyncRoute(async (request, response) => {
  if (!authAvailability().passwordReset) throw new HttpError(503, 'Password reset emails are not available yet. Contact the HAEVN administrator for help.', 'email_unavailable');
  const body = parsedBody(z.object({ email }), request);
  await sendResponse(await forward(request, '/request-password-reset', { email: body.email.toLowerCase(), redirectTo: `${config.appBaseUrl}/?reset_password=1` }), response);
}));

router.post('/api/auth/reset-password', asyncRoute(async (request, response) => {
  const body = parsedBody(z.object({ token: z.string().min(1).max(512), newPassword: password }), request);
  await sendResponse(await forward(request, '/reset-password', body), response);
}));

router.get('/api/auth/reset-password/:token', asyncRoute(async (request, response) => {
  const url = new URL(request.originalUrl, authBaseUrl());
  await sendResponse(await forward(request, `${url.pathname.slice('/api/auth'.length)}${url.search}`), response);
}));

router.post('/api/auth/send-verification-email', asyncRoute(async (request, response) => {
  if (!authAvailability().emailVerification) throw new HttpError(503, 'Email verification is not available yet. Contact the HAEVN administrator for help.', 'email_unavailable');
  const token = request.header('authorization')?.replace(/^Bearer /, '') || '';
  let user;
  try { user = await localAdminAuth.getUser((await localAdminAuth.verifyIdToken(token)).uid); }
  catch { throw new HttpError(401, 'You must be signed in.', 'auth_required'); }
  if (!user.email) throw new HttpError(403, 'A parent account is required.', 'parent_required');
  const body = parsedBody(z.object({ inviteToken: z.string().max(512).optional() }), request);
  const callbackURL = new URL('/', config.appBaseUrl);
  if (body.inviteToken) callbackURL.searchParams.set('invite_token', body.inviteToken);
  await sendResponse(await forward(request, '/send-verification-email', { email: user.email, callbackURL: callbackURL.href }), response);
}));

router.get('/api/auth/verify-email', asyncRoute(async (request, response) => {
  const url = new URL(request.originalUrl, authBaseUrl());
  await sendResponse(await forward(request, `/verify-email${url.search}`), response);
}));

const popupOrigin = (request: Request): string => {
  const origin = String(request.query.origin || '');
  if (![...config.corsOrigins, config.appBaseUrl].includes(origin)) throw new HttpError(400, 'Invalid sign-in destination.', 'invalid_origin');
  return origin;
};

router.post('/api/auth/google/native', asyncRoute(async (request, response) => {
  if (!authAvailability().google) throw new HttpError(503, 'Google sign-in is not configured.', 'google_unavailable');
  const body = parsedBody(z.object({
    idToken: z.string().min(32).max(8192).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  }).strict(), request);
  await consumeFixedWindowQuotas([{ scope: `google-native\0${requestNetworkAddress(request)}`, limit: 10, windowMs: 60_000 }]);
  // Better Auth verifies Google's signature, issuer, audience and expiry, then
  // resolves the verified provider subject to the existing imported account.
  // Never accept a caller-provided UID, email, profile or provider selection.
  await sendSessionResponse(await forward(request, '/sign-in/social', {
    provider: 'google', idToken: { token: body.idToken },
  }), response);
}));

router.get('/api/auth/google/start', asyncRoute(async (request, response) => {
  if (!authAvailability().google) throw new HttpError(503, 'Google sign-in is not configured.', 'google_unavailable');
  const origin = popupOrigin(request);
  const callbackURL = `${authBaseUrl()}/api/auth/google/complete?origin=${encodeURIComponent(origin)}`;
  const result = await forward(request, '/sign-in/social', { provider: 'google', callbackURL, errorCallbackURL: callbackURL, disableRedirect: true });
  if (!result.ok) { await sendResponse(result, response); return; }
  const payload = await result.json() as { url?: string };
  if (!payload.url || new URL(payload.url).hostname !== 'accounts.google.com') throw new HttpError(502, 'Google sign-in could not be started.', 'google_unavailable');
  const cookies = result.headers.getSetCookie();
  if (cookies.length) response.setHeader('Set-Cookie', cookies);
  response.redirect(303, payload.url);
}));

router.get('/api/auth/callback/google', asyncRoute(async (request, response) => {
  const url = new URL(request.originalUrl, authBaseUrl());
  await sendResponse(await forward(request, `/callback/google${url.search}`), response);
}));

router.get('/api/auth/google/complete', asyncRoute(async (request, response) => {
  const origin = popupOrigin(request);
  const result = await (await getLocalAuth()).api.getSession({ headers: headersFor(request) });
  let payload: Record<string, unknown> = { type: 'haevn-auth', error: 'Google sign-in did not finish. Please try again.' };
  if (result) {
    const claims = await localAdminAuth.verifyIdToken(result.session.token);
    if (claims.role !== 'child') payload = { type: 'haevn-auth', token: result.session.token, user: publicAuthUser(await localAdminAuth.getUser(claims.uid)), claims };
  }
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const serialized = JSON.stringify({ payload, origin }).replaceAll('<', '\\u003c');
  response.type('html').send(`<!doctype html><meta charset="utf-8"><title>HAEVN sign-in</title><p>You can return to HAEVN.</p><script id="haevn-auth-data" type="application/json">${serialized}</script><script src="/api/auth/popup.js" defer></script>`);
}));

router.get('/api/auth/popup.js', (_request, response) => {
  response.type('application/javascript').send("'use strict';const data=JSON.parse(document.getElementById('haevn-auth-data').textContent);if(window.opener){for(const origin of (data.origins||[data.origin])){try{window.opener.postMessage(data.payload,origin);}catch(error){}}window.close();}");
});

// Better Auth redirects OAuth failures (expired or mismatched state, a
// cancelled consent screen, an unlinked account) to `${basePath}/error`.
// Without this route the browser showed the API's raw JSON 404.
const googleSignInErrors: Record<string, string> = {
  state_mismatch: 'Google sign-in expired or was started in another window. Please try again.',
  state_not_found: 'Google sign-in expired or was started in another window. Please try again.',
  please_restart_the_process: 'Google sign-in expired or was started in another window. Please try again.',
  access_denied: 'Google sign-in was cancelled.',
  account_not_linked: 'This Google account is not linked to a HAEVN parent account. Sign in with your email and password first.',
  unable_to_link_account: 'This Google account is not linked to a HAEVN parent account. Sign in with your email and password first.',
  signup_disabled: 'No HAEVN parent account uses this Google account yet.',
  unable_to_create_user: 'No HAEVN parent account uses this Google account yet.',
};

router.get('/api/auth/error', (request, response) => {
  const code = String(request.query.error || '');
  const reason = /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
  const message = googleSignInErrors[reason] || 'Google sign-in did not finish. Please try again.';
  // The popup's opener origin is unknown here, so address each configured
  // HTTPS website origin; postMessage delivers only to the matching one.
  const origins = [...new Set([config.appBaseUrl, ...config.corsOrigins])].filter(origin => origin.startsWith('https://'));
  const serialized = JSON.stringify({ payload: { type: 'haevn-auth', error: message, reason }, origins }).replaceAll('<', '\\u003c');
  const appLink = new URL('/', config.appBaseUrl).href;
  response.status(400);
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  response.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HAEVN sign-in</title><p>${message}</p><p><a href="${appLink}">Return to HAEVN</a></p><script id="haevn-auth-data" type="application/json">${serialized}</script><script src="/api/auth/popup.js" defer></script>`);
});

export default router;
