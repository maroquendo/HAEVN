// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPendingRegistration,
  pendingRegistrationNameFor,
  rememberPendingRegistration,
} from '../services/registrationState';

describe('pending parent registration identity', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it('makes the submitted name available before Firebase profile propagation', () => {
    rememberPendingRegistration(' Parent@Example.com ', '  Jordan Rivera ');
    expect(pendingRegistrationNameFor('parent@example.com')).toBe('Jordan Rivera');
    expect(pendingRegistrationNameFor('someone@example.com')).toBeUndefined();
  });

  it('clears only the matching registration after bootstrap succeeds', () => {
    rememberPendingRegistration('parent@example.com', 'Jordan');
    clearPendingRegistration('other@example.com');
    expect(pendingRegistrationNameFor('parent@example.com')).toBe('Jordan');
    clearPendingRegistration('parent@example.com');
    expect(pendingRegistrationNameFor('parent@example.com')).toBeUndefined();
  });
});
