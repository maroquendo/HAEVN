import { apiFetch } from './apiClient';
import { Capacitor } from '@capacitor/core';

const FCM_TOKEN_STORAGE_KEY = 'haevn_fcm_token';
const DEFAULT_ICON = '/apple-touch-icon.png';

export type PushRegistrationStatus =
  | 'registered'
  | 'local-only'
  | 'permission-denied'
  | 'unsupported';

export interface PushRegistrationResult {
  status: PushRegistrationStatus;
  token?: string;
  reason?: string;
}

interface RegisterPushOptions {
  requestPermission?: boolean;
}

export interface ForegroundMessagePayload {
  notification?: {
    title?: string;
    body?: string;
    image?: string;
  };
  data?: Record<string, string>;
}

/**
 * Convert a notification link into a same-app path. Keeping this check in one
 * place makes taps on OS notifications and in-app foreground banners obey the
 * same allowlist and prevents notification data from becoming an open redirect.
 */
export const trustedNotificationPath = (link: unknown): string | null => {
  if (typeof window === 'undefined' || typeof link !== 'string' || link.length > 2_048) return null;
  try {
    const target = new URL(link, window.location.origin);
    if (target.username || target.password) return null;
    const trustedProductionHost = target.protocol === 'https:'
      && (!target.port || target.port === '443')
      && ['gotohaevn.com', 'www.gotohaevn.com'].includes(target.hostname);
    if (target.origin !== window.location.origin && !trustedProductionHost) return null;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
};

const registerNativePush = async (requestPermission = true): Promise<PushRegistrationResult> => {
  const { PushNotifications } = await import('@capacitor/push-notifications');
  let permission = await PushNotifications.checkPermissions();
  if (requestPermission && (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale')) {
    permission = await PushNotifications.requestPermissions();
  }
  if (permission.receive !== 'granted') {
    return { status: 'permission-denied', reason: 'Notification permission was denied.' };
  }

  let resolveToken!: (token: string) => void;
  let rejectToken!: (error: Error) => void;
  const tokenPromise = new Promise<string>((resolve, reject) => {
    resolveToken = resolve;
    rejectToken = reject;
  });
  const registration = await PushNotifications.addListener('registration', result => resolveToken(result.value));
  const registrationError = await PushNotifications.addListener('registrationError', error => {
    rejectToken(new Error(error.error || 'Native push registration failed.'));
  });
  const timeoutId = setTimeout(() => rejectToken(new Error('Native push registration timed out.')), 20_000);
  let token: string;
  try {
    [, token] = await Promise.all([PushNotifications.register(), tokenPromise]);
  } finally {
    clearTimeout(timeoutId);
    await registration.remove();
    await registrationError.remove();
  }

  await apiFetch<{ registered: boolean }>('/api/notifications/devices', {
    method: 'POST',
    body: JSON.stringify({
      token,
      platform: Capacitor.getPlatform(),
      permission: 'granted',
      userAgent: navigator.userAgent,
    }),
  });
  localStorage.setItem(FCM_TOKEN_STORAGE_KEY, token);
  return { status: 'registered', token };
};

const hasNotificationSupport = (): boolean =>
  typeof window !== 'undefined'
  && 'Notification' in window
  && 'serviceWorker' in navigator;

const serviceWorkerReady = async (): Promise<ServiceWorkerRegistration> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Notifications could not start. Reload HAEVN and try again.')), 10_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const browserNotificationGuidance = (): string => {
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return appleMobile
    ? 'For iPad notifications, open HAEVN in Safari, choose Share → Add to Home Screen, then open that icon and enable notifications. Watching in a browser tab still works.'
    : 'This browser does not support notifications. You can still use HAEVN and see new videos when you open it.';
};

/**
 * Register this browser with Firebase Cloud Messaging and then associate the
 * FCM token with the signed-in HAEVN account on the backend.
 */
export const registerForPushNotifications = async (
  options: RegisterPushOptions = {}
): Promise<PushRegistrationResult> => {
  if (Capacitor.isNativePlatform()) {
    try {
      return await registerNativePush(options.requestPermission !== false);
    } catch (error) {
      return {
        status: 'unsupported',
        reason: error instanceof Error ? error.message : 'Native push registration failed.',
      };
    }
  }
  if (!hasNotificationSupport()) {
    return { status: 'unsupported', reason: browserNotificationGuidance() };
  }

  let permission = Notification.permission;
  if (permission === 'default' && options.requestPermission !== false) {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    return {
      status: 'permission-denied',
      reason: permission === 'denied'
        ? 'Notification permission was denied.'
        : 'Notification permission has not been granted.',
    };
  }

  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim();
  if (!vapidKey) {
    return {
      status: 'local-only',
      reason: 'Push delivery is not configured; local notifications remain available.',
    };
  }

  try {
    const { getMessaging, getToken, isSupported } = await import('firebase/messaging');
    if (!(await isSupported())) {
      return {
        status: 'local-only',
        reason: 'Firebase push is unavailable in this browser; local notifications remain available.',
      };
    }

    const serviceWorkerRegistration = await serviceWorkerReady();
    const token = await getToken(getMessaging(), {
      vapidKey,
      serviceWorkerRegistration,
    });

    if (!token) {
      return {
        status: 'local-only',
        reason: 'No push token was issued; local notifications remain available.',
      };
    }

    await apiFetch<{ registered: boolean }>('/api/notifications/devices', {
      method: 'POST',
      body: JSON.stringify({
        token,
        platform: 'web',
        permission,
        userAgent: navigator.userAgent,
      }),
    }, { auth: true });

    localStorage.setItem(FCM_TOKEN_STORAGE_KEY, token);
    return { status: 'registered', token };
  } catch (error) {
    console.warn('Push registration failed; local notifications remain available.', error);
    return {
      status: 'local-only',
      reason: error instanceof Error ? error.message : 'Push registration failed.',
    };
  }
};

/** Remove the current browser token from the account and Firebase Messaging. */
export const unregisterPushNotifications = async (): Promise<void> => {
  const token = localStorage.getItem(FCM_TOKEN_STORAGE_KEY);
  if (!token) return;

  let backendError: unknown;
  try {
    await apiFetch<{ removed: boolean }>('/api/notifications/devices', {
      method: 'DELETE',
      body: JSON.stringify({ token }),
    }, { auth: true });
  } catch (error) {
    // Still invalidate the platform token locally. This prevents an old server
    // registration from continuing to deliver family notifications after logout.
    backendError = error;
  }

  try {
    if (Capacitor.isNativePlatform()) {
      const { PushNotifications } = await import('@capacitor/push-notifications');
      await PushNotifications.unregister();
    } else {
      const { deleteToken, getMessaging, isSupported } = await import('firebase/messaging');
      if (await isSupported()) await deleteToken(getMessaging());
    }
  } finally {
    localStorage.removeItem(FCM_TOKEN_STORAGE_KEY);
  }
  if (backendError) throw backendError;
};

/**
 * Deliver foreground FCM messages through the same local notification UI.
 * Returns an unsubscribe callback; callers should invoke it during cleanup.
 */
export const listenForForegroundPush = async (
  onPayload?: (payload: ForegroundMessagePayload) => void
): Promise<() => void> => {
  if (Capacitor.isNativePlatform()) {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    const received = await PushNotifications.addListener('pushNotificationReceived', notification => {
      onPayload?.({
        notification: { title: notification.title, body: notification.body },
        data: Object.fromEntries(Object.entries(notification.data || {}).map(([key, value]) => [key, String(value)])),
      });
    });
    const action = await PushNotifications.addListener('pushNotificationActionPerformed', event => {
      const path = trustedNotificationPath(event.notification.data?.link);
      if (path) window.location.assign(path);
    });
    return () => {
      void received.remove();
      void action.remove();
    };
  }

  if (!import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim()) return () => undefined;
  const { getMessaging, isSupported, onMessage } = await import('firebase/messaging');
  if (!(await isSupported())) return () => undefined;

  return onMessage(getMessaging(), payload => {
    const normalizedPayload = payload as ForegroundMessagePayload;
    onPayload?.(normalizedPayload);

    const title = normalizedPayload.notification?.title;
    if (title) {
      void showLocalNotification(title, {
        body: normalizedPayload.notification?.body,
        icon: normalizedPayload.notification?.image || DEFAULT_ICON,
        data: normalizedPayload.data,
      });
    }
  });
};

/** Show a device-local notification when push delivery is unavailable. */
export const showLocalNotification = async (
  title: string,
  options: NotificationOptions = {}
): Promise<void> => {
  if (!hasNotificationSupport()) {
    console.warn('Notifications are not supported in this browser.');
    return;
  }

  if (Notification.permission !== 'granted') {
    console.info('Notification permission has not been granted.');
    return;
  }

  try {
    const registration = await serviceWorkerReady();
    await registration.showNotification(title, {
      ...options,
      icon: options.icon || DEFAULT_ICON,
      badge: options.badge || DEFAULT_ICON,
    });
  } catch (error) {
    console.error('Error displaying notification:', error);
  }
};
