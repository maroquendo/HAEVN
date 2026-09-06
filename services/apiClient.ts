import { auth, getAppCheckToken } from './firebase';
import { Capacitor } from '@capacitor/core';

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const normalizeBaseUrl = (value?: string): string => (value || '').trim().replace(/\/$/, '');
const PRODUCTION_API_BASE_URL = 'https://haevn-api.srv1306301.hstgr.cloud';

export const getConfiguredApiBaseUrl = (): string => {
  const configured = normalizeBaseUrl(import.meta.env.VITE_API_BASE_URL);
  if (Capacitor.isNativePlatform()) {
    return normalizeBaseUrl(import.meta.env.VITE_NATIVE_API_BASE_URL) || configured || PRODUCTION_API_BASE_URL;
  }
  return configured || (import.meta.env.DEV ? '' : PRODUCTION_API_BASE_URL);
};

export const getConfiguredMediaApiBaseUrl = (): string => {
  const sharedMediaUrl = normalizeBaseUrl(import.meta.env.VITE_MEDIA_API_URL);
  const configured = Capacitor.isNativePlatform()
    ? normalizeBaseUrl(import.meta.env.VITE_NATIVE_MEDIA_API_URL) || sharedMediaUrl
    : sharedMediaUrl;
  if (configured) return configured;

  // Static Hosting and the Hostinger backend have separate origins. Native apps
  // also use the public backend; only browser development uses local FastAPI.
  return import.meta.env.DEV && !Capacitor.isNativePlatform()
    ? 'http://localhost:9123'
    : getConfiguredApiBaseUrl();
};

export const resolveApiUrl = (path: string, baseUrl = getConfiguredApiBaseUrl()): string => {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${baseUrl}${normalizedPath}`;
};

export interface ApiFetchOptions {
  auth?: boolean;
  baseUrl?: string;
  timeoutMs?: number;
}

export const apiFetch = async <T>(
  path: string,
  init: RequestInit = {},
  options: ApiFetchOptions = {}
): Promise<T> => {
  const { auth: requireAuth = true, baseUrl, timeoutMs = 20_000 } = options;
  const headers = new Headers(init.headers || {});

  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  if (requireAuth) {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new ApiError('You must be signed in to complete this action.', 401, 'auth_required');
    }
    headers.set('Authorization', `Bearer ${await currentUser.getIdToken()}`);
  }

  const appCheckToken = await getAppCheckToken();
  if (appCheckToken) {
    headers.set('X-Firebase-AppCheck', appCheckToken);
  }

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) abortFromCaller();
  else init.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(resolveApiUrl(path, baseUrl), {
      ...init,
      headers,
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type') || '';
    if (response.ok && !contentType.includes('application/json')) {
      throw new ApiError('The service returned an unexpected response. Please try again after it is available.', 502, 'invalid_response');
    }
    const payload = contentType.includes('application/json')
      ? await response.json()
      : await response.text();

    if (!response.ok) {
      const body = payload as { message?: string; error?: string; detail?: string; code?: string; details?: unknown };
      throw new ApiError(
        body?.message || body?.error || body?.detail || `Request failed with status ${response.status}.`,
        response.status,
        body?.code,
        body?.details
      );
    }

    return payload as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('The request timed out. Please try again.', 408, 'request_timeout');
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
    init.signal?.removeEventListener('abort', abortFromCaller);
  }
};
