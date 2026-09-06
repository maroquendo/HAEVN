import { defineSecret } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import { createApp } from './app';
import { config } from './config';

const childLoginPepper = defineSecret('CHILD_LOGIN_PEPPER');
const resendApiKey = defineSecret('RESEND_API_KEY');
const geminiApiKey = defineSecret('GEMINI_API_KEY');

export const api = onRequest({
  region: config.region,
  // Destructive reset/deletion routes perform bounded, retry-safe cleanup and
  // can legitimately outlive ordinary interactive requests on large families.
  timeoutSeconds: 540,
  memory: '512MiB',
  secrets: [childLoginPepper, resendApiKey, geminiApiKey],
}, createApp());

export {
  cleanupDeletedVideo,
  notifySubscriptionRefreshed,
  notifyVideoCreated,
  notifyWishCreated,
  notifyWishFulfilled,
} from './triggers';
export { cleanupExpiredInvitations } from './invitationCleanup';
export { refreshDueSubscriptions } from './subscriptionRefreshSchedule';
