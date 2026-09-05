import { Capacitor } from '@capacitor/core';

export const DEFAULT_PUBLIC_APP_URL = 'https://gotohaevn.com';

interface PublicAppUrlContext {
  configuredUrl?: string;
  browserOrigin?: string;
  isNative?: boolean;
  allowInsecureDevelopmentUrl?: boolean;
}

const normalizeBaseUrl = (value: string | undefined, allowHttp: boolean): string | null => {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    const protocolAllowed = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
    if (!protocolAllowed || parsed.username || parsed.password) return null;
    parsed.hash = '';
    parsed.search = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
};

/** Resolve a link that works outside the Capacitor WebView and localhost. */
export const resolvePublicAppBaseUrl = (context: PublicAppUrlContext = {}): string => {
  const allowHttp = context.allowInsecureDevelopmentUrl === true;
  const configured = normalizeBaseUrl(context.configuredUrl, allowHttp);
  if (configured) return configured;

  if (context.isNative) return DEFAULT_PUBLIC_APP_URL;

  return normalizeBaseUrl(context.browserOrigin, allowHttp) || DEFAULT_PUBLIC_APP_URL;
};

export const getPublicAppBaseUrl = (): string => resolvePublicAppBaseUrl({
  configuredUrl: import.meta.env.VITE_APP_BASE_URL,
  browserOrigin: typeof window === 'undefined' ? undefined : window.location.origin,
  isNative: Capacitor.isNativePlatform(),
  allowInsecureDevelopmentUrl: import.meta.env.DEV,
});

export const buildPublicAppUrl = (
  path = '/',
  searchParams?: Record<string, string | undefined>
): string => {
  const url = new URL(path, `${getPublicAppBaseUrl()}/`);
  Object.entries(searchParams || {}).forEach(([key, value]) => {
    if (value !== undefined) url.searchParams.set(key, value);
  });
  return url.toString();
};
