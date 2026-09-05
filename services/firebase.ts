import { initializeApp } from 'firebase/app';
import { Capacitor } from '@capacitor/core';
import {
    AppCheck,
    CustomProvider,
    ReCaptchaEnterpriseProvider,
    getToken as getFirebaseAppCheckToken,
    initializeAppCheck
} from 'firebase/app-check';
import {
    getAuth,
    initializeAuth,
    indexedDBLocalPersistence,
    GoogleAuthProvider,
    signInWithPopup,
    signInWithCredential,
    signOut as firebaseSignOut,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    sendPasswordResetEmail,
    sendEmailVerification,
    signInWithCustomToken,
    updateProfile,
    User as FirebaseUser
} from 'firebase/auth';
import { User } from '../types';
import { buildPublicAppUrl } from './appUrl';
import { clearPendingRegistration, rememberPendingRegistration } from './registrationState';

const firebaseConfig = {
    apiKey: "AIzaSyBq6d2XV4gjy-3KuhPgSdsSsVabmGMxwIU",
    authDomain: "gen-lang-client-0636949609.firebaseapp.com",
    projectId: "gen-lang-client-0636949609",
    storageBucket: "gen-lang-client-0636949609.firebasestorage.app",
    messagingSenderId: "525364614633",
    appId: "1:525364614633:web:0951be67bb82294e89e778",
    measurementId: "G-HMS4C6BQ2J"
};

import { initializeFirestore, persistentLocalCache } from 'firebase/firestore';

// Initialize Firebase
export const firebaseApp = initializeApp(firebaseConfig);
export const auth = Capacitor.isNativePlatform()
    ? initializeAuth(firebaseApp, { persistence: indexedDBLocalPersistence })
    : getAuth(firebaseApp);
export const db = initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache()
});
const googleProvider = new GoogleAuthProvider();

const initializeAppProtection = async (): Promise<AppCheck | null> => {
    try {
        if (Capacitor.isNativePlatform()) {
            const { FirebaseAppCheck } = await import('@capacitor-firebase/app-check');
            await FirebaseAppCheck.initialize({ isTokenAutoRefreshEnabled: true });

            // Firestore and Auth use the Firebase JavaScript SDK inside the
            // WebView. Bridge native Play Integrity/App Attest tokens into that
            // SDK so Firebase products and HAEVN's own APIs share one attestation.
            return initializeAppCheck(firebaseApp, {
                provider: new CustomProvider({
                    getToken: async () => {
                        const result = await FirebaseAppCheck.getToken({ forceRefresh: false });
                        return {
                            token: result.token,
                            expireTimeMillis: result.expireTimeMillis || Date.now() + 50 * 60 * 1000,
                        };
                    },
                }),
                isTokenAutoRefreshEnabled: true,
            });
        }

        const enterpriseSiteKey = (import.meta.env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY || '').trim();
        if (!enterpriseSiteKey) return null;

        return initializeAppCheck(firebaseApp, {
            provider: new ReCaptchaEnterpriseProvider(enterpriseSiteKey),
            isTokenAutoRefreshEnabled: true,
        });
    } catch (error) {
        // App Check enforcement is enabled separately on the server/Firebase
        // console. Keeping initialization non-fatal lets local development run
        // without production attestation credentials while still failing closed
        // once enforcement is switched on.
        console.warn('Firebase App Check could not be initialized.', error);
        return null;
    }
};

export const appCheckReady = initializeAppProtection();

export const getAppCheckToken = async (): Promise<string | null> => {
    const appCheck = await appCheckReady;
    if (!appCheck) return null;
    try {
        return (await getFirebaseAppCheckToken(appCheck, false)).token;
    } catch (error) {
        console.warn('Firebase App Check token could not be obtained.', error);
        return null;
    }
};

// ==================== GOOGLE AUTH ====================

export const signInWithGoogle = async () => {
    try {
        if (Capacitor.isNativePlatform()) {
            const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
            const nativeResult = await FirebaseAuthentication.signInWithGoogle();
            const idToken = nativeResult.credential?.idToken;
            if (!idToken) throw new Error('Google did not return a usable identity token.');
            const credential = GoogleAuthProvider.credential(idToken);
            return (await signInWithCredential(auth, credential)).user;
        }
        const result = await signInWithPopup(auth, googleProvider);
        return result.user;
    } catch (error) {
        console.error("Error signing in with Google", error);
        throw error;
    }
};

// ==================== EMAIL/PASSWORD AUTH ====================

/**
 * Register a new parent account with email and password
 */
export const registerWithEmail = async (email: string, password: string, displayName: string) => {
    rememberPendingRegistration(email, displayName);
    let accountCreated = false;
    try {
        const result = await createUserWithEmailAndPassword(auth, email, password);
        accountCreated = true;

        // Update the user's display name
        await updateProfile(result.user, {
            displayName: displayName,
        });

        return result.user;
    } catch (error: any) {
        if (!accountCreated) clearPendingRegistration(email);
        console.error("Error registering with email", error);
        // Provide user-friendly error messages
        if (error.code === 'auth/email-already-in-use') {
            throw new Error('This email is already registered. Please sign in instead.');
        } else if (error.code === 'auth/weak-password') {
            throw new Error('Password is too weak. Please use at least 8 characters.');
        } else if (error.code === 'auth/invalid-email') {
            throw new Error('Please enter a valid email address.');
        }
        throw error;
    }
};

/**
 * Sign in with email and password
 */
export const signInWithEmail = async (email: string, password: string) => {
    try {
        const result = await signInWithEmailAndPassword(auth, email, password);
        return result.user;
    } catch (error: any) {
        console.error("Error signing in with email", error);
        // Provide user-friendly error messages
        if (error.code === 'auth/user-not-found' || error.code === 'auth/wrong-password' || error.code === 'auth/invalid-credential') {
            throw new Error('Invalid email or password. Please try again.');
        } else if (error.code === 'auth/too-many-requests') {
            throw new Error('Too many failed attempts. Please try again later.');
        }
        throw error;
    }
};

/**
 * Send password reset email
 */
export const sendPasswordReset = async (email: string) => {
    try {
        await sendPasswordResetEmail(auth, email);
        return true;
    } catch (error: any) {
        console.error("Error sending password reset", error);
        if (error.code === 'auth/user-not-found') {
            throw new Error('No account found with this email address.');
        }
        throw error;
    }
};

// ==================== SIGN OUT ====================

export const signOut = async () => {
    try {
        if (Capacitor.isNativePlatform()) {
            const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
            await FirebaseAuthentication.signOut().catch(error => {
                console.warn('Native Firebase sign-out did not complete cleanly.', error);
            });
        }
        await firebaseSignOut(auth);
    } catch (error) {
        console.error("Error signing out", error);
        throw error;
    }
};

/** Exchange the short-lived server-issued child token for a normal Firebase session. */
export const signInChildWithCustomToken = async (customToken: string) => {
    const result = await signInWithCustomToken(auth, customToken);
    return result.user;
};

/** Invitations require a verified adult email before membership is changed. */
export const sendVerificationEmail = async (inviteToken?: string): Promise<void> => {
    if (!auth.currentUser) throw new Error('You must be signed in.');
    await sendEmailVerification(auth.currentUser, {
        url: buildPublicAppUrl('/', inviteToken ? { invite_token: inviteToken.trim() } : undefined),
    });
};

// ==================== HELPER FUNCTIONS ====================

/**
 * Validate password strength (minimum 8 characters)
 */
export const validatePassword = (password: string): { valid: boolean; error?: string } => {
    if (password.length < 8) {
        return { valid: false, error: 'Password must be at least 8 characters long.' };
    }
    return { valid: true };
};

/**
 * Helper to map Firebase user to our App's User type
 */
export const mapFirebaseUserToAppUser = (firebaseUser: FirebaseUser, role: 'parent' | 'child' = 'parent'): User => {
    return {
        id: firebaseUser.uid,
        name: firebaseUser.displayName || 'User',
        avatarUrl: firebaseUser.photoURL || '/apple-touch-icon.png',
        role: role,
        status: 'active',
        email: firebaseUser.email || '',
    };
};
