// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock, nativeState, pushMocks } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  nativeState: { value: false },
  pushMocks: {
    checkPermissions: vi.fn(),
    addListener: vi.fn(),
  },
}));
vi.mock('../services/apiClient', () => ({ apiFetch: apiFetchMock }));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.value,
    getPlatform: () => 'android',
  },
}));
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    checkPermissions: pushMocks.checkPermissions,
    addListener: pushMocks.addListener,
  },
}));

import {
  listenForForegroundPush,
  registerForPushNotifications,
  showLocalNotification,
  trustedNotificationPath,
} from '../services/notificationService';

describe('notification service', () => {
  const originalNotification = Object.getOwnPropertyDescriptor(window, 'Notification');
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const showNotification = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    apiFetchMock.mockReset();
    nativeState.value = false;
    pushMocks.checkPermissions.mockReset();
    pushMocks.addListener.mockReset();
    showNotification.mockClear();
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: {
        permission: 'granted',
        requestPermission: vi.fn().mockResolvedValue('granted'),
      },
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    });
    vi.stubEnv('VITE_FIREBASE_VAPID_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalNotification) Object.defineProperty(window, 'Notification', originalNotification);
    else Reflect.deleteProperty(window, 'Notification');
    if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
    else Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('keeps local notifications available when FCM is not configured', async () => {
    await expect(registerForPushNotifications()).resolves.toMatchObject({
      status: 'local-only',
    });
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('shows local notifications through the installed service worker', async () => {
    await showLocalNotification('New wish', { body: 'A child made a wish.' });

    expect(showNotification).toHaveBeenCalledWith('New wish', expect.objectContaining({
      body: 'A child made a wish.',
      icon: '/apple-touch-icon.png',
    }));
  });

  it('reports a native registration failure as an error, not nonexistent local delivery', async () => {
    nativeState.value = true;
    pushMocks.checkPermissions.mockRejectedValue(new Error('FCM is unavailable.'));

    await expect(registerForPushNotifications()).resolves.toEqual({
      status: 'unsupported',
      reason: 'FCM is unavailable.',
    });
  });

  it('surfaces native foreground messages to the application callback', async () => {
    nativeState.value = true;
    const listeners: Record<string, (payload: any) => void> = {};
    pushMocks.addListener.mockImplementation(async (event: string, listener: (payload: any) => void) => {
      listeners[event] = listener;
      return { remove: vi.fn().mockResolvedValue(undefined) };
    });
    const onPayload = vi.fn();
    const stop = await listenForForegroundPush(onPayload);

    listeners.pushNotificationReceived({
      title: 'New wish',
      body: 'Avery added a wish.',
      data: { view: 'wishlist', link: '/?view=wishlist' },
    });
    expect(onPayload).toHaveBeenCalledWith({
      notification: { title: 'New wish', body: 'Avery added a wish.' },
      data: { view: 'wishlist', link: '/?view=wishlist' },
    });
    stop();
  });

  it('allows only same-app notification destinations', () => {
    expect(trustedNotificationPath('/?view=wishlist')).toBe('/?view=wishlist');
    expect(trustedNotificationPath('https://gotohaevn.com/?view=subscriptions'))
      .toBe('/?view=subscriptions');
    expect(trustedNotificationPath('https://www.gotohaevn.com/family#member'))
      .toBe('/family#member');
    expect(trustedNotificationPath('https://evil.example/?view=wishlist')).toBeNull();
    expect(trustedNotificationPath('javascript:alert(1)')).toBeNull();
    expect(trustedNotificationPath('https://user:password@gotohaevn.com/')).toBeNull();
  });
});
