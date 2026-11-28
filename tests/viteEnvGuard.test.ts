import { describe, expect, it } from 'vitest';
import { assertNoServerSecretsInClientEnv } from '../vite.config';

describe('client build environment guard', () => {
  it('allows public website configuration', () => {
    expect(() => assertNoServerSecretsInClientEnv({
      VITE_API_BASE_URL: 'https://gotohaevn.com',
      VITE_FIREBASE_VAPID_KEY: 'public-vapid-key',
      GEMINI_API_KEY: 'server-only-values-without-the-prefix-are-ignored',
    })).not.toThrow();
  });

  it('rejects server-only credentials exposed with the VITE_ prefix', () => {
    for (const name of ['VITE_GEMINI_API_KEY', 'VITE_RESEND_API_KEY', 'VITE_BETTER_AUTH_SECRET', 'VITE_CHILD_LOGIN_PEPPER']) {
      expect(() => assertNoServerSecretsInClientEnv({ [name]: 'value' })).toThrow(name);
    }
  });

  it('ignores empty placeholders', () => {
    expect(() => assertNoServerSecretsInClientEnv({ VITE_GEMINI_API_KEY: '' })).not.toThrow();
  });
});
