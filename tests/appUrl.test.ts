import { describe, expect, it } from 'vitest';
import { DEFAULT_PUBLIC_APP_URL, resolvePublicAppBaseUrl } from '../services/appUrl';

describe('public app URL resolution', () => {
  it('uses the configured HTTPS production URL', () => {
    expect(resolvePublicAppBaseUrl({
      configuredUrl: 'https://app.example.com/',
      browserOrigin: 'http://localhost:3000',
      isNative: true,
    })).toBe('https://app.example.com');
  });

  it('never exposes a Capacitor localhost origin as a copied link', () => {
    expect(resolvePublicAppBaseUrl({
      browserOrigin: 'http://localhost',
      isNative: true,
    })).toBe(DEFAULT_PUBLIC_APP_URL);
  });

  it('permits an HTTP browser origin only in explicit development mode', () => {
    expect(resolvePublicAppBaseUrl({
      browserOrigin: 'http://localhost:5173',
      allowInsecureDevelopmentUrl: true,
    })).toBe('http://localhost:5173');
    expect(resolvePublicAppBaseUrl({
      browserOrigin: 'http://localhost:5173',
    })).toBe(DEFAULT_PUBLIC_APP_URL);
  });

  it('rejects credentials embedded in a configured URL', () => {
    expect(resolvePublicAppBaseUrl({
      configuredUrl: 'https://user:secret@app.example.com',
    })).toBe(DEFAULT_PUBLIC_APP_URL);
  });
});
