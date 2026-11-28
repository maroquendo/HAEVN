import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateStandaloneEnvironment } from '../src/serverConfig';

const environment = {
  DATABASE_URL: 'postgresql://localhost/haevn_test', BETTER_AUTH_SECRET: 'b'.repeat(32), MEDIA_INTERNAL_API_SECRET: 'c'.repeat(32), CHILD_LOGIN_PEPPER: 'a'.repeat(32), APP_BASE_URL: 'https://gotohaevn.com',
  MEDIA_STORAGE_BACKEND: 'local', MEDIA_LOCAL_DIR: path.join(os.tmpdir(), 'media'), BACKGROUND_STATE_DIR: path.join(os.tmpdir(), 'state'),
};
describe('standalone environment validation', () => {
  it('requires persistent state, explicit HTTPS origins, valid secrets, and bounded listeners', () => {
    expect(validateStandaloneEnvironment(environment)).toMatchObject({ port: 8080, documentLimit: 2000 });
    for (const invalid of [{ CHILD_LOGIN_PEPPER: 'short' }, { APP_BASE_URL: 'http://gotohaevn.com' }, { CORS_ORIGINS: '*' }, { BACKGROUND_STATE_DIR: '' }, { MEDIA_LOCAL_DIR: '../media' }, { BACKGROUND_DOCUMENT_LIMIT: '1000000' }]) {
      expect(() => validateStandaloneEnvironment({ ...environment, ...invalid })).toThrow();
    }
  });
  it('accepts both PostgreSQL URI schemes and rejects other databases', () => {
    expect(() => validateStandaloneEnvironment({ ...environment, DATABASE_URL: 'postgres://haevn:secret@postgres:5432/haevn' })).not.toThrow();
    for (const DATABASE_URL of ['', 'mysql://localhost/haevn', 'https://postgres.example.com']) {
      expect(() => validateStandaloneEnvironment({ ...environment, DATABASE_URL })).toThrow();
    }
  });
  it('allows exact mobile loopback origins while rejecting remote HTTP origins', () => {
    expect(() => validateStandaloneEnvironment({ ...environment, CORS_ORIGINS: 'https://gotohaevn.com,capacitor://localhost,http://localhost,https://localhost' })).not.toThrow();
    expect(() => validateStandaloneEnvironment({ ...environment, CORS_ORIGINS: 'http://remote.example.com' })).toThrow();
    expect(() => validateStandaloneEnvironment({ ...environment, CORS_ORIGINS: 'capacitor://remote.example.com' })).toThrow();
  });
});
