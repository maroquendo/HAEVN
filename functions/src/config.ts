const csv = (value?: string): string[] =>
  (value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);

const booleanFlag = (name: string, value?: string, fallback = false): boolean => {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`${name} must be true or false.`);
};

export const config = {
  region: process.env.FUNCTION_REGION || 'us-central1',
  appBaseUrl: (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  corsOrigins: csv(process.env.CORS_ORIGINS || process.env.APP_BASE_URL || 'http://localhost:3000'),
  requireAppCheck: booleanFlag('REQUIRE_APP_CHECK', process.env.REQUIRE_APP_CHECK, false),
  childLoginPepper: (): string => {
    const value = process.env.CHILD_LOGIN_PEPPER;
    if (!value || value.length < 32) {
      throw new Error('CHILD_LOGIN_PEPPER must be configured with at least 32 characters.');
    }
    return value;
  },
  resendApiKey: (): string | undefined => process.env.RESEND_API_KEY,
  emailFrom: process.env.EMAIL_FROM || 'HAEVN <noreply@example.com>',
  geminiApiKey: (): string | undefined => process.env.GEMINI_API_KEY,
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
};
