import path from 'node:path';

export const validateStandaloneEnvironment = (environment: NodeJS.ProcessEnv = process.env) => {
  const projectId = 'haevn-hostinger';
  // node-postgres accepts both URI schemes; the runtime example uses postgres://.
  if (!/^postgres(ql)?:\/\//.test(environment.DATABASE_URL || '')) throw new Error('DATABASE_URL must identify the dedicated PostgreSQL database.');
  if (!environment.BETTER_AUTH_SECRET || environment.BETTER_AUTH_SECRET.length < 32) throw new Error('BETTER_AUTH_SECRET must have at least 32 characters.');
  if (!environment.MEDIA_INTERNAL_API_SECRET || environment.MEDIA_INTERNAL_API_SECRET.length < 32) throw new Error('MEDIA_INTERNAL_API_SECRET must have at least 32 characters.');
  if (environment.REQUIRE_APP_CHECK === 'true') throw new Error('Google App Check is unavailable in the local deployment.');
  if (!environment.CHILD_LOGIN_PEPPER || environment.CHILD_LOGIN_PEPPER.length < 32) throw new Error('CHILD_LOGIN_PEPPER must have at least 32 characters.');
  const appBaseUrl = environment.APP_BASE_URL;
  const origins = (environment.CORS_ORIGINS || appBaseUrl || '').split(',').map(origin => origin.trim()).filter(Boolean);
  if (!appBaseUrl || origins.length === 0) throw new Error('APP_BASE_URL and allowed CORS origins must be configured.');
  const validateWebOrigin = (value: string) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('The standalone production API requires explicit HTTPS website origins.');
    }
  };
  validateWebOrigin(appBaseUrl);
  for (const value of origins) {
    // Capacitor uses these exact app origins. Remote HTTP sites and arbitrary
    // custom schemes remain rejected while existing mobile clients keep access.
    if (['capacitor://localhost', 'http://localhost', 'https://localhost'].includes(value)) continue;
    validateWebOrigin(value);
  }
  const backend = environment.MEDIA_STORAGE_BACKEND;
  if (backend !== 'local') throw new Error('The Hostinger deployment requires MEDIA_STORAGE_BACKEND=local.');
  if (backend === 'local' && (!environment.MEDIA_LOCAL_DIR || !path.isAbsolute(environment.MEDIA_LOCAL_DIR))) {
    throw new Error('MEDIA_LOCAL_DIR must point to an absolute persistent mount.');
  }
  if (!environment.BACKGROUND_STATE_DIR || !path.isAbsolute(environment.BACKGROUND_STATE_DIR)) {
    throw new Error('BACKGROUND_STATE_DIR must point to an absolute persistent mount.');
  }
  const port = Number(environment.PORT || 8080);
  const documentLimit = Number(environment.BACKGROUND_DOCUMENT_LIMIT || 2000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port.');
  if (!Number.isInteger(documentLimit) || documentLimit < 1 || documentLimit > 10_000) {
    throw new Error('BACKGROUND_DOCUMENT_LIMIT must be an integer between 1 and 10000.');
  }
  return { projectId, port, documentLimit, stateDirectory: environment.BACKGROUND_STATE_DIR };
};
