// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/mediaCacheService', () => ({
  MAX_CACHE_BYTES: 500 * 1024 * 1024,
  getCacheStorageStats: vi.fn().mockResolvedValue({
    totalBytes: 0,
    totalVideos: 0,
    formattedSize: '0 MB',
    usagePercent: 0,
  }),
  clearAllMediaCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/emailService', () => ({
  getMailtoLink: vi.fn(),
  generateInviteLink: vi.fn(),
}));

import SettingsView from '../components/SettingsView';

const family = {
  id: 'family-1',
  name: 'Family',
  avatarUrl: 'family.png',
  ownerId: 'parent-1',
  members: [],
};

const currentUser = {
  id: 'parent-1',
  name: 'Parent',
  avatarUrl: 'parent.png',
  role: 'parent' as const,
  status: 'active' as const,
};

const baseProps = {
  controls: {
    dailyTimeLimit: 60,
    schedule: { start: '08:00', end: '20:00' },
    isEnabled: true,
    strictPrivacy: true,
  },
  onUpdateControls: vi.fn(),
  family,
  currentUser,
  onAddMember: vi.fn().mockResolvedValue(null),
  onEditMember: vi.fn(),
  onRemoveMember: vi.fn(),
  onResetPin: vi.fn().mockResolvedValue('123456'),
  onSuspendChild: vi.fn().mockResolvedValue(undefined),
  onUnsuspendChild: vi.fn().mockResolvedValue(undefined),
};

describe('Settings notification registration', () => {
  const originalNotification = Object.getOwnPropertyDescriptor(window, 'Notification');

  beforeEach(() => {
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: { permission: 'default' },
    });
  });

  afterEach(() => {
    cleanup();
    if (originalNotification) Object.defineProperty(window, 'Notification', originalNotification);
    else Reflect.deleteProperty(window, 'Notification');
  });

  it('shows the confirmed cross-device push state', async () => {
    const onEnableNotifications = vi.fn().mockImplementation(async () => {
      Object.defineProperty(window.Notification, 'permission', { configurable: true, value: 'granted' });
      return { status: 'registered' as const, token: 'fcm-token' };
    });
    render(<SettingsView {...baseProps} onEnableNotifications={onEnableNotifications} />);

    fireEvent.click(screen.getByRole('button', { name: 'Enable notifications' }));

    await waitFor(() => expect(screen.getByText('Push enabled')).toBeDefined());
    expect(screen.getByRole('status').textContent).toContain('Push notifications are enabled');
    expect(onEnableNotifications).toHaveBeenCalledTimes(1);
  });

  it('shows a useful error returned by registration', async () => {
    const onEnableNotifications = vi.fn().mockResolvedValue({
      status: 'unsupported' as const,
      reason: 'Push messaging is unavailable in this browser.',
    });
    render(<SettingsView {...baseProps} onEnableNotifications={onEnableNotifications} />);

    fireEvent.click(screen.getByRole('button', { name: 'Enable notifications' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('unavailable'));
    expect(screen.getByText('Needs attention')).toBeDefined();
  });
});
