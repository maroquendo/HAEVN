// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../services/firebase', () => ({ auth: { currentUser: { getIdToken: async () => 'test-token' } }, getAppCheckToken: async () => null }));
import { apiFetch } from '../services/apiClient';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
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
