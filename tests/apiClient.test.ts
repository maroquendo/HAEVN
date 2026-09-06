// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { isNativePlatform } = vi.hoisted(() => ({ isNativePlatform: vi.fn(() => false) }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform } }));
vi.mock('../services/firebase', () => ({ auth: { currentUser: { getIdToken: async () => 'test-token' } }, getAppCheckToken: async () => null }));
import { apiFetch, getConfiguredApiBaseUrl, getConfiguredMediaApiBaseUrl, resolveApiUrl } from '../services/apiClient';

beforeEach(() => {
  isNativePlatform.mockReturnValue(false);
  vi.stubEnv('DEV', false);
  for (const name of ['VITE_API_BASE_URL', 'VITE_MEDIA_API_URL', 'VITE_NATIVE_API_BASE_URL', 'VITE_NATIVE_MEDIA_API_URL']) {
    vi.stubEnv(name, '');
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('API deployment routing', () => {
  it('uses the Hostinger origin for production API and media requests', () => {
    expect(getConfiguredApiBaseUrl()).toBe('https://haevn-api.srv1306301.hstgr.cloud');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://haevn-api.srv1306301.hstgr.cloud');
    expect(resolveApiUrl('/api/session')).toBe('https://haevn-api.srv1306301.hstgr.cloud/api/session');
  });

  it('sends authentication directly to the configured API without a hosting redirect', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await apiFetch('/api/session');
    const [url, request] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://haevn-api.srv1306301.hstgr.cloud/api/session');
    expect(new Headers(request.headers).get('Authorization')).toBe('Bearer test-token');
  });

  it('retains browser development routes without leaking localhost into native apps', () => {
    vi.stubEnv('DEV', true);
    expect(getConfiguredApiBaseUrl()).toBe('');
    expect(getConfiguredMediaApiBaseUrl()).toBe('http://localhost:9123');
    isNativePlatform.mockReturnValue(true);
    expect(getConfiguredApiBaseUrl()).toBe('https://haevn-api.srv1306301.hstgr.cloud');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://haevn-api.srv1306301.hstgr.cloud');
  });

  it('supports explicit local or cloud service origins', () => {
    vi.stubEnv('VITE_API_BASE_URL', ' http://localhost:5001/project/us-central1/api/ ');
    vi.stubEnv('VITE_MEDIA_API_URL', ' https://haevn-media.example.run.app/ ');
    expect(resolveApiUrl('api/health')).toBe('http://localhost:5001/project/us-central1/api/api/health');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://haevn-media.example.run.app');
  });

  it('applies native overrides only to native requests and falls back to shared configuration', () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://shared.example.test/');
    vi.stubEnv('VITE_MEDIA_API_URL', 'https://shared-media.example.test/');
    vi.stubEnv('VITE_NATIVE_API_BASE_URL', ' https://native.example.test/ ');
    vi.stubEnv('VITE_NATIVE_MEDIA_API_URL', ' https://native-media.example.test/ ');
    expect(getConfiguredApiBaseUrl()).toBe('https://shared.example.test');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://shared-media.example.test');
    isNativePlatform.mockReturnValue(true);
    expect(getConfiguredApiBaseUrl()).toBe('https://native.example.test');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://native-media.example.test');
    vi.stubEnv('VITE_NATIVE_API_BASE_URL', ' ');
    vi.stubEnv('VITE_NATIVE_MEDIA_API_URL', ' ');
    expect(getConfiguredApiBaseUrl()).toBe('https://shared.example.test');
    expect(getConfiguredMediaApiBaseUrl()).toBe('https://shared-media.example.test');
  });
});

describe('API transport failure handling', () => {
  it('rejects a hosting fallback HTML page instead of treating it as a successful API response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>app</html>', { headers: { 'content-type': 'text/html' } })));
    await expect(apiFetch('/api/session')).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it('keeps the timeout active when a caller supplies its own abort signal', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })));
    const request = apiFetch('/api/session', { signal: new AbortController().signal }, { timeoutMs: 100 });
    const assertion = expect(request).rejects.toMatchObject({ code: 'request_timeout' });
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
  });
});
