import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/admin', () => ({ adminDb: {}, adminAuth: {} }));
vi.mock('../src/config', () => ({ config: {
  appBaseUrl: 'https://gotohaevn.com',
  corsOrigins: ['https://gotohaevn.com', 'https://www.gotohaevn.com', 'capacitor://localhost', 'http://localhost'],
} }));
vi.mock('../src/localAuth', () => ({
  authAvailability: () => ({ google: true }), authBaseUrl: () => 'https://haevn.example.test',
  getLocalAuth: async () => ({ handler: vi.fn() }), localAdminAuth: { verifyIdToken: vi.fn() },
}));
vi.mock('../src/security', () => ({ consumeFixedWindowQuotas: vi.fn(), requestNetworkAddress: () => '192.0.2.42' }));
import router from '../src/routes/auth';

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express(); app.use(router);
  app.use((_request: any, response: any) => response.status(404).json({ error: 'Endpoint not found.', code: 'not_found' }));
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

const embeddedData = (html: string) => JSON.parse(/<script id="haevn-auth-data" type="application\/json">(.*?)<\/script>/.exec(html)![1]);

describe('Google sign-in error page', () => {
  it('replaces the raw 404 with a readable page that reports to the sign-in popup opener', async () => {
    const response = await fetch(`${base}/api/auth/error?error=state_mismatch`);
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await response.text();
    expect(html).toContain('Google sign-in expired');
    expect(html).toContain('href="https://gotohaevn.com/"');
    expect(embeddedData(html)).toEqual({
      payload: { type: 'haevn-auth', error: expect.stringContaining('expired'), reason: 'state_mismatch' },
      origins: ['https://gotohaevn.com', 'https://www.gotohaevn.com'],
    });
  });

  it('never reflects unexpected input into the page', async () => {
    const html = await (await fetch(`${base}/api/auth/error?error=${encodeURIComponent('<script>alert(1)</script>')}`)).text();
    expect(html).not.toContain('alert(1)');
    expect(embeddedData(html).payload.reason).toBe('unknown');
    expect(html).toContain('Google sign-in did not finish');
  });

  it('popup script posts to every configured origin and closes', async () => {
    const script = await (await fetch(`${base}/api/auth/popup.js`)).text();
    const posted: string[] = [];
    const window = { opener: { postMessage: (_payload: unknown, origin: string) => posted.push(origin) }, close: vi.fn() };
    const document = { getElementById: () => ({ textContent: JSON.stringify({ payload: { type: 'haevn-auth' }, origins: ['https://a.test', 'https://b.test'] }) }) };
    new Function('window', 'document', script)(window, document);
    expect(posted).toEqual(['https://a.test', 'https://b.test']);
    expect(window.close).toHaveBeenCalled();
    posted.length = 0;
    const single = { getElementById: () => ({ textContent: JSON.stringify({ payload: {}, origin: 'https://only.test' }) }) };
    new Function('window', 'document', script)(window, single);
    expect(posted).toEqual(['https://only.test']);
  });
});
