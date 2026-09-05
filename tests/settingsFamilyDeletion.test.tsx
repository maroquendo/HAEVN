// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  name: 'Rivera Family',
  avatarUrl: '/family.png',
  ownerId: 'owner-1',
  members: [{
    id: 'owner-1',
    name: 'Owner',
    avatarUrl: '/owner.png',
    role: 'parent' as const,
    status: 'active' as const,
  }],
};

const baseProps = {
  controls: {
    dailyTimeLimit: 60,
    schedule: { start: '08:00', end: '20:00' },
    isEnabled: true,
    strictPrivacy: false,
  },
  onUpdateControls: vi.fn(),
  family,
  currentUser: family.members[0],
  onAddMember: vi.fn().mockResolvedValue(null),
  onEditMember: vi.fn(),
  onRemoveMember: vi.fn().mockResolvedValue(undefined),
  onResetPin: vi.fn().mockResolvedValue('123456'),
  onSuspendChild: vi.fn().mockResolvedValue(undefined),
  onUnsuspendChild: vi.fn().mockResolvedValue(undefined),
};

afterEach(cleanup);

describe('owner danger-zone deletion', () => {
  const openDeletion = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Admin Manager' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete family and account' }));
  };

  it('requires the exact family name or DELETE before calling the endpoint', async () => {
    const onDeleteFamily = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView {...baseProps} onDeleteFamily={onDeleteFamily} />);
    openDeletion();

    const confirmButton = screen.getByRole('button', { name: 'Permanently delete family and account' });
    const input = screen.getByLabelText('Deletion confirmation');
    expect(confirmButton).toHaveProperty('disabled', true);

    fireEvent.change(input, { target: { value: 'rivera family' } });
    expect(confirmButton).toHaveProperty('disabled', true);
    fireEvent.change(input, { target: { value: 'Rivera Family' } });
    expect(confirmButton).toHaveProperty('disabled', false);
    fireEvent.click(confirmButton);

    await waitFor(() => expect(onDeleteFamily).toHaveBeenCalledWith('Rivera Family'));
  });

  it('keeps a server conflict visible and retryable', async () => {
    const onDeleteFamily = vi.fn().mockRejectedValue(new Error('Remove all other active adults first.'));
    render(<SettingsView {...baseProps} onDeleteFamily={onDeleteFamily} />);
    openDeletion();
    fireEvent.change(screen.getByLabelText('Deletion confirmation'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete family and account' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('active adults'));
    expect(screen.getByRole('button', { name: 'Permanently delete family and account' }))
      .toHaveProperty('disabled', false);
  });
});
