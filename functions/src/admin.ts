import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAppCheck } from 'firebase-admin/app-check';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';

if (getApps().length === 0) {
  initializeApp({
    // A VPS key signs child custom tokens locally; keyless cloud deployments
    // keep using their normal application-default credentials.
    ...(process.env.FIREBASE_ADMIN_KEY_FILE ? { credential: cert(process.env.FIREBASE_ADMIN_KEY_FILE) } : {}),
    projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  });
}

export const adminAuth = getAuth();
export const adminAppCheck = getAppCheck();
export const adminDb = getFirestore();
export const adminMessaging = getMessaging();
export const adminStorage = getStorage();

adminDb.settings({ ignoreUndefinedProperties: true });
