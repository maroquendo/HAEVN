// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import FamilyView from '../components/FamilyView';
import SettingsView from '../components/SettingsView';
import type { Family, User } from '../types';

const owner: User = {
  id: 'owner-1',
  name: 'Owner',
  avatarUrl: '/owner.png',
  role: 'parent',
  status: 'active',
};

const child: User = {
  id: 'child-1',
  name: 'Avery',
  avatarUrl: '/avery.png',
  role: 'child',
  status: 'active',
};

const family: Family = {
  id: 'family-1',
  name: 'Rivera',
  avatarUrl: '/family.png',
  ownerId: owner.id,
  members: [owner, child],
};

const baseFamilyProps = {
  family,
  currentUser: owner,
  onAddMember: vi.fn().mockResolvedValue(null),
  onEditMember: vi.fn().mockResolvedValue({ updated: true }),
  onRemoveMember: vi.fn().mockResolvedValue(undefined),
  onResetPin: vi.fn().mockResolvedValue('246810'),
  onSuspendChild: vi.fn().mockResolvedValue(undefined),
  onUnsuspendChild: vi.fn().mockResolvedValue(undefined),
  onUpdateSharingRules: vi.fn().mockResolvedValue(undefined),
};

const baseSettingsProps = {
  controls: {
    dailyTimeLimit: 60,
    schedule: { start: '08:00', end: '20:00' },
    isEnabled: true,
    strictPrivacy: true,
  },
  onUpdateControls: vi.fn().mockResolvedValue(undefined),
  family,
  currentUser: owner,
  onAddMember: vi.fn().mockResolvedValue(null),
  onEditMember: vi.fn().mockResolvedValue({ updated: true }),
  onRemoveMember: vi.fn().mockResolvedValue(undefined),
  onResetPin: vi.fn().mockResolvedValue('246810'),
  onSuspendChild: vi.fn().mockResolvedValue(undefined),
  onUnsuspendChild: vi.fn().mockResolvedValue(undefined),
};

const deferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('async family administration UX', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('keeps a failed FamilyView rename open and retryable', async () => {
    const rename = deferred<{ updated: boolean }>();
    const onEditMember = vi.fn().mockReturnValue(rename.promise);
    vi.spyOn(window, 'prompt').mockReturnValue('Avery Renamed');
    render(<FamilyView {...baseFamilyProps} onEditMember={onEditMember} />);

    fireEvent.click(screen.getByText('Avery'));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

    expect(screen.getByRole('button', { name: 'Renaming…' })).toHaveProperty('disabled', true);
    rename.reject(new Error('Rename service unavailable.'));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Rename service unavailable'));
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('heading', { name: 'Avery', level: 3 })).toBeDefined();
  });

  it('surfaces FamilyView PIN and suspend failures without closing the member', async () => {
    const onResetPin = vi.fn().mockRejectedValue(new Error('PIN reset failed.'));
    const onSuspendChild = vi.fn().mockRejectedValue(new Error('Suspend failed.'));
    render(
      <FamilyView
        {...baseFamilyProps}
        onResetPin={onResetPin}
        onSuspendChild={onSuspendChild}
      />,
    );

    fireEvent.click(screen.getByText('Avery'));
    fireEvent.click(screen.getByRole('button', { name: 'Reset PIN' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('PIN reset failed'));

    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Suspend failed'));
    expect(screen.getByRole('button', { name: 'Suspend' })).toHaveProperty('disabled', false);
  });

  it('offers manual child credential copy when clipboard access fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard denied.'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const onAddMember = vi.fn().mockResolvedValue({ ...child, joinPin: '246810' });
    render(<FamilyView {...baseFamilyProps} onAddMember={onAddMember} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText(/Name \(e\.g\. Timmy/i), { target: { value: 'Avery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create PIN Account' }));
    await screen.findByText('246810');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Name + PIN' }));

    const fallback = await screen.findByLabelText('Child login details for manual copy') as HTMLTextAreaElement;
    expect(fallback.value).toContain('Name: Avery');
    expect(fallback.value).toContain('PIN: 246810');
    expect(screen.getByRole('alert').textContent).toContain('copy the text below manually');
  });

  it('guards FamilyView member creation synchronously and keeps backend failures retryable', async () => {
    const creation = deferred<User | null>();
    const onAddMember = vi.fn().mockReturnValue(creation.promise);
    render(<FamilyView {...baseFamilyProps} onAddMember={onAddMember} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText(/Name \(e\.g\. Timmy/i), { target: { value: 'Jordan' } });
    const submit = screen.getByRole('button', { name: 'Create PIN Account' });
    act(() => {
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onAddMember).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Creating Account…' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', true);

    creation.reject(new Error('Child creation is temporarily unavailable.'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable'));
    expect(screen.getByRole('button', { name: 'Create PIN Account' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', false);
  });

  it('shows pending and error states for Settings member mutations', async () => {
    const suspension = deferred<void>();
    const onSuspendChild = vi.fn().mockReturnValue(suspension.promise);
    render(<SettingsView {...baseSettingsProps} onSuspendChild={onSuspendChild} />);
    fireEvent.click(screen.getByRole('button', { name: 'Admin Manager' }));

    fireEvent.click(screen.getByRole('button', { name: 'Suspend Avery' }));
    expect(screen.getByRole('status').textContent).toContain('Suspending Avery');
    expect(screen.getByRole('button', { name: 'Saving status for Avery' })).toHaveProperty('disabled', true);

    suspension.reject(new Error('Status service unavailable.'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Status service unavailable'));
    expect(screen.getByRole('button', { name: 'Suspend Avery' })).toHaveProperty('disabled', false);
  });

  it('awaits family reset, disables duplicate clicks, and exposes reset failure', async () => {
    const reset = deferred<void>();
    const onResetFamilyData = vi.fn().mockReturnValue(reset.promise);
    render(<SettingsView {...baseSettingsProps} onResetFamilyData={onResetFamilyData} />);
    fireEvent.click(screen.getByRole('button', { name: 'Admin Manager' }));

    fireEvent.click(screen.getByRole('button', { name: 'Reset Family Data' }));
    const pendingButton = screen.getByRole('button', { name: 'Resetting Family Data…' });
    expect(pendingButton).toHaveProperty('disabled', true);
    fireEvent.click(pendingButton);
    expect(onResetFamilyData).toHaveBeenCalledTimes(1);

    reset.reject(new Error('Family reset could not complete.'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not complete'));
    expect(screen.getByRole('button', { name: 'Reset Family Data' })).toHaveProperty('disabled', false);
  });

  it('offers manual invite copy in Settings when clipboard access fails', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('Clipboard denied.')) },
    });
    const onAddMember = vi.fn().mockResolvedValue({
      id: 'adult-1',
      name: 'Taylor',
      avatarUrl: '/taylor.png',
      role: 'parent',
      status: 'pending',
      email: 'taylor@example.com',
      inviteUrl: 'https://gotohaevn.com/?invite_token=secure-token',
    });
    render(<SettingsView {...baseSettingsProps} onAddMember={onAddMember} />);
    fireEvent.click(screen.getByRole('button', { name: 'Admin Manager' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invite Adult' }));
    fireEvent.change(screen.getByPlaceholderText('friend@example.com'), { target: { value: 'taylor@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation' }));
    await screen.findByText('Secure Invitation Ready');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Secure Invite' }));

    const fallback = await screen.findByLabelText('Invitation link for manual copy') as HTMLTextAreaElement;
    expect(fallback.value).toContain('invite_token=secure-token');
    expect(screen.getByRole('alert').textContent).toContain('copy the text below manually');
  });

  it('guards Settings member creation synchronously and restores the form after failure', async () => {
    const creation = deferred<User | null>();
    const onAddMember = vi.fn().mockReturnValue(creation.promise);
    render(<SettingsView {...baseSettingsProps} onAddMember={onAddMember} />);
    fireEvent.click(screen.getByRole('button', { name: 'Admin Manager' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText('e.g., Leo'), { target: { value: 'Jordan' } });
    const submit = screen.getByRole('button', { name: 'Create Account' });
    act(() => {
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onAddMember).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Creating Account…' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', true);

    creation.reject(new Error('Member service is temporarily unavailable.'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable'));
    expect(screen.getByRole('button', { name: 'Create Account' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', false);
  });
});
