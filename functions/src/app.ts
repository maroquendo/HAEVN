import cors from 'cors';
import express from 'express';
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
import authRouter from './routes/auth';
import dataRouter from './routes/data';
import internalMediaRouter from './routes/internalMedia';

export interface AppOptions { checkReady?: () => Promise<void> }

/** Shared HTTP surface for Cloud Functions and the standalone private API. */
export const createApp = (options: AppOptions = {}) => {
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
  app.use(express.json({ limit: '512kb', strict: true }));
  app.use('/internal/media', internalMediaRouter);
  app.use(authRouter);

  app.get('/api/health', (_request, response) => {
    response.json({ ok: true, service: 'haevn-api' });
  });

  app.get('/api/ready', async (_request, response) => {
    try {
      await options.checkReady?.();
      response.json({ ok: true, service: 'haevn-api' });
    } catch {
      response.status(503).json({ ok: false, code: 'service_not_ready' });
    }
  });

  app.use('/api', createAppCheckMiddleware(config.requireAppCheck));

  app.use(sessionRouter);
  app.use(dataRouter);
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

  return app;
};
