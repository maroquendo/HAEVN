import { describe, expect, it } from 'vitest';
import { childLoginRateScopes, requestNetworkAddress } from '../src/security';

describe('child login abuse scopes', () => {
  it('uses Express trusted-proxy IP or the socket, not a raw forwarded header or User-Agent', () => {
    const request = {
      ip: '203.0.113.8',
      socket: { remoteAddress: '10.0.0.2' },
      headers: { 'x-forwarded-for': '198.51.100.7', 'user-agent': 'rotating-agent' },
    };
    expect(requestNetworkAddress(request as never)).toBe('203.0.113.8');
    expect(requestNetworkAddress({ ip: '', socket: { remoteAddress: '10.0.0.2' } } as never)).toBe('10.0.0.2');
  });

  it('keeps broad network/name and narrow credential scopes stable', () => {
    const first = childLoginRateScopes('203.0.113.8', '  Alex  Smith ', 'credential-a');
    const changedCredential = childLoginRateScopes('203.0.113.8', 'alex smith', 'credential-b');
    expect(first.map(scope => scope.limit)).toEqual([20, 10, 50, 5]);
    expect(first.slice(0, 3).map(scope => scope.key)).toEqual(changedCredential.slice(0, 3).map(scope => scope.key));
    expect(first[3].key).not.toBe(changedCredential[3].key);
  });
});
