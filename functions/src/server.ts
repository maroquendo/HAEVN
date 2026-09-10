import { mkdir } from 'node:fs/promises';
import { createApp } from './app';
import { adminDb, localDatabase } from './admin';
import { initializeLocalAuth, closeLocalAuth } from './localAuth';
import { startBackgroundWorker } from './background';
import { assertSafeDirectory, localMediaStorage } from './mediaStorage';
import { validateStandaloneEnvironment } from './serverConfig';

const start = async (): Promise<void> => {
  const settings = validateStandaloneEnvironment();
  await localDatabase.initialize();
  await initializeLocalAuth();
  const media = localMediaStorage();
  if (media) {
    await mkdir(media.root, { recursive: true, mode: 0o700 });
    await assertSafeDirectory(media.root);
  }
  let probe: Promise<void> | undefined;
  let lastSuccessfulProbe = 0;
  let stopping = false;
  const checkDatabase = async () => {
    if (Date.now() - lastSuccessfulProbe < 30_000) return;
    if (!probe) {
      probe = adminDb.doc('systemState/readiness').get().then(() => { lastSuccessfulProbe = Date.now(); }).finally(() => { probe = undefined; });
    }
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([probe, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Database readiness check timed out.')), 8000);
      })]);
    } finally { if (timeout) clearTimeout(timeout); }
  };
  // Fail startup unless the configured database can actually serve reads.
  await checkDatabase();
  const worker = await startBackgroundWorker(settings.stateDirectory, settings.documentLimit);
  const app = createApp({ checkReady: async () => {
    if (stopping) throw new Error('The API is shutting down.');
    worker.assertHealthy();
    await checkDatabase();
  } });
  const server = app.listen(settings.port, '0.0.0.0', () => {
    console.log('HAEVN API listening.', { port: settings.port, mediaBackend: process.env.MEDIA_STORAGE_BACKEND || 'local' });
  });
  server.requestTimeout = 540_000;
  server.headersTimeout = 30_000;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      console.error('Graceful shutdown deadline reached; pending operations remain retryable.');
      process.exit(1);
    }, 55_000);
    deadline.unref();
    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
        worker.stop(),
      ]);
      await adminDb.terminate();
      await closeLocalAuth();
      clearTimeout(deadline);
    } catch (error) { console.error('Graceful shutdown failed.', error); process.exitCode = 1; }
  };
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
};

void start().catch(error => { console.error('HAEVN API startup failed.', error); process.exit(1); });
