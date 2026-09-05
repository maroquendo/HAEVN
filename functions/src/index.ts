import cors from 'cors';
import express from 'express';
import { defineSecret } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import { createAppCheckMiddleware } from './appCheck';
import { config } from './config';
import { errorHandler } from './http';
import aiRouter from './routes/ai';
import childrenRouter from './routes/children';
import familyContentRouter from './routes/familyContent';
import familyDeletionRouter from './routes/familyDeletion';
import invitationsRouter from './routes/invitations';
import membersRouter from './routes/members';
import notificationsRouter from './routes/notifications';
import playbackRouter from './routes/playback';
import sessionRouter from './routes/session';
import subscriptionsRouter from './routes/subscriptions';

const childLoginPepper = defineSecret('CHILD_LOGIN_PEPPER');
const resendApiKey = defineSecret('RESEND_API_KEY');
const geminiApiKey = defineSecret('GEMINI_API_KEY');

const app = express();
app.disable('x-powered-by');
// Cloud Functions is the single trusted edge hop. Express therefore derives
// request.ip from the right-most forwarded address instead of trusting a
// caller-controlled first X-Forwarded-For value.
app.set('trust proxy', 1);
app.use((_request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(cors({
  credentials: false,
  origin(origin, callback) {
    if (!origin || config.corsOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error('Origin not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'X-Firebase-AppCheck'],
  maxAge: 3600,
}));
app.use(express.json({ limit: '64kb', strict: true }));

app.get('/api/health', (_request, response) => {
  response.json({ ok: true, service: 'haevn-api' });
});

app.use('/api', createAppCheckMiddleware(config.requireAppCheck));

app.use(sessionRouter);
app.use(childrenRouter);
app.use(familyContentRouter);
app.use(familyDeletionRouter);
app.use(invitationsRouter);
app.use(membersRouter);
app.use(aiRouter);
app.use(notificationsRouter);
app.use(playbackRouter);
app.use(subscriptionsRouter);

app.use((_request, response) => {
  response.status(404).json({ error: 'Endpoint not found.', code: 'not_found' });
});
app.use(errorHandler);

export const api = onRequest({
  region: config.region,
  // Destructive reset/deletion routes perform bounded, retry-safe cleanup and
  // can legitimately outlive ordinary interactive requests on large families.
  timeoutSeconds: 540,
  memory: '512MiB',
  secrets: [childLoginPepper, resendApiKey, geminiApiKey],
}, app);

export {
  cleanupDeletedVideo,
  notifySubscriptionRefreshed,
  notifyVideoCreated,
  notifyWishCreated,
  notifyWishFulfilled,
} from './triggers';
export { cleanupExpiredInvitations } from './invitationCleanup';
export { refreshDueSubscriptions } from './subscriptionRefreshSchedule';
