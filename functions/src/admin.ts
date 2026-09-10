import type { AppCheck } from 'firebase-admin/app-check';
import type { Messaging } from 'firebase-admin/messaging';
import type { Storage } from 'firebase-admin/storage';
import { createPostgresStore } from './postgres';
import { localAdminAuth } from './localAuth';

export const localDatabase = createPostgresStore(process.env.DATABASE_URL || 'postgresql://localhost/haevn_unconfigured');
// The domain services retain their document contract. Storage and transactions
// now execute in PostgreSQL, without initializing a Firebase application.
export const adminDb = localDatabase;
export const adminAuth = localAdminAuth;
const unavailable = (): never => { throw new Error('This Google service is not enabled in the Hostinger deployment.'); };
export const adminAppCheck = { verifyToken: unavailable } as unknown as AppCheck;
export const adminStorage = { bucket: unavailable } as unknown as Storage;
export const adminMessaging = { sendEachForMulticast: unavailable } as unknown as Messaging;
