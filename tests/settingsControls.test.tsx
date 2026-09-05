// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Family, ParentalControls, User } from '../types';

const cache = vi.hoisted(() => ({ stats: vi.fn(), clear: vi.fn() }));
vi.mock('../services/mediaCacheService', () => ({
  MAX_CACHE_BYTES: 500 * 1024 * 1024,
  getCacheStorageStats: cache.stats,
  clearAllMediaCache: cache.clear,
}));
import SettingsView from '../components/SettingsView';

const owner: User = { id: 'owner', name: 'Owner', role: 'parent', status: 'active', avatarUrl: '/owner.png' };
const child: User = { id: 'child', name: 'Avery', role: 'child', status: 'active', avatarUrl: '/child.png' };
const family: Family = { id: 'family', name: 'Family', members: [owner, child], ownerId: owner.id, avatarUrl: '', contentGeneration: 0 };
const controls: ParentalControls = { dailyTimeLimit: 60, schedule: { start: '08:00', end: '20:00' }, isEnabled: true, strictPrivacy: true, contentGeneration: 0 };
const props = { family, controls, currentUser: owner, onUpdateControls: vi.fn(), onAddMember: vi.fn(), onEditMember: vi.fn(), onRemoveMember: vi.fn(), onResetPin: vi.fn(), onSuspendChild: vi.fn(), onUnsuspendChild: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  cache.stats.mockResolvedValue({ totalVideos: 1, totalBytes: 1024, formattedSize: '1 KB', usagePercent: 0 });
  cache.clear.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('settings controls and device storage', () => {
  it('shows an actionable loading state when the family is unavailable', () => {
    render(<SettingsView {...props} family={null} />);
    expect(screen.getByRole('status').textContent).toContain('Family settings are loading');
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull();
  });

  it('counts the whole device cache, including child-preview downloads, and exposes retry after clear fails', async () => {
    cache.clear.mockRejectedValueOnce(new Error('Storage is temporarily unavailable.'));
    render(<SettingsView {...props} family={{ ...family, contentGeneration: 7 }} controls={{ ...controls, contentGeneration: 7 }} />);
    await waitFor(() => expect(cache.stats).toHaveBeenCalledWith());
    const clear = screen.getByRole('button', { name: 'Clear Video Cache' });
    await waitFor(() => expect(clear).toHaveProperty('disabled', false));
    fireEvent.click(clear);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Storage is temporarily unavailable'));
    expect(clear).toHaveProperty('disabled', false);
    fireEvent.click(clear);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Offline video cache cleared'));
  });

  it('preserves a draft across equivalent snapshots and requires reloading genuinely changed remote settings', () => {
    const view = render(<SettingsView {...props} />);
    fireEvent.change(screen.getByRole('slider', { name: 'Daily time limit' }), { target: { value: '120' } });
    view.rerender(<SettingsView {...props} controls={{ ...controls, schedule: { ...controls.schedule } }} />);
    expect(screen.getByRole('slider')).toHaveProperty('value', '120');
    expect(screen.queryByRole('alert')).toBeNull();
    view.rerender(<SettingsView {...props} controls={{ ...controls, dailyTimeLimit: 90 }} />);
    expect(screen.getByRole('slider')).toHaveProperty('value', '120');
    expect(screen.getByRole('alert').textContent).toContain('changed on another device');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Reload saved controls' }));
    expect(screen.getByRole('slider')).toHaveProperty('value', '90');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('locks pending controls, prevents duplicate saves, and clears the saved state on a later edit', async () => {
    let resolve!: () => void;
    const update = vi.fn().mockReturnValue(new Promise<void>(done => { resolve = done; }));
    render(<SettingsView {...props} onUpdateControls={update} />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '120' } });
    const save = screen.getByRole('button', { name: 'Save Changes' });
    act(() => {
      save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(update).toHaveBeenCalledOnce();
    expect(screen.getByRole('group', { name: 'Parental controls' })).toHaveProperty('disabled', true);
    await act(async () => resolve());
    expect(screen.getByRole('button', { name: /Saved!/ })).toBeDefined();
    fireEvent.change(screen.getByRole('slider'), { target: { value: '135' } });
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDefined();
  });

  it('does not persist an empty schedule and keeps failed control saves retryable', async () => {
    const update = vi.fn().mockRejectedValue(new Error('Save service unavailable.'));
    render(<SettingsView {...props} onUpdateControls={update} />);
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('valid start and end time');
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Save service unavailable'));
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', false);
    expect(screen.getByLabelText('Start time')).toHaveProperty('value', '09:00');
  });

  it('reconciles a remote snapshot received while a save is pending, including after failure', async () => {
    let reject!: (reason: Error) => void;
    const update = vi.fn().mockReturnValue(new Promise<void>((_, fail) => { reject = fail; }));
    const view = render(<SettingsView {...props} onUpdateControls={update} />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    view.rerender(<SettingsView {...props} controls={{ ...controls, dailyTimeLimit: 90 }} onUpdateControls={update} />);
    await act(async () => reject(new Error('Network unavailable.')));
    expect(screen.getByRole('slider')).toHaveProperty('value', '120');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Reload saved controls' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Reload saved controls' }));
    expect(screen.getByRole('slider')).toHaveProperty('value', '90');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', false);
  });

  it('applies a weekend bonus only to the selected child and can restore family defaults', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView {...props} onUpdateControls={update} />);
    fireEvent.click(screen.getByRole('button', { name: 'Avery' }));
    fireEvent.change(screen.getByLabelText('Weekend bonus time'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0]).toMatchObject({ childOverrides: { child: { weekendBonusMinutes: 30 } } });
    expect(update.mock.calls[0][0].weekendExtraMinutes).toBeUndefined();
    await waitFor(() => expect(screen.getByRole('group', { name: 'Parental controls' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'Use family defaults for this child' }));
    expect(screen.getByLabelText('Weekend bonus time')).toHaveProperty('value', '0');
  });

  it('discards old drafts after a content reset and never writes controls from the previous generation', () => {
    const view = render(<SettingsView {...props} />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '240' } });
    view.rerender(<SettingsView {...props} family={{ ...family, contentGeneration: 1 }} />);
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', true);
    view.rerender(<SettingsView {...props} family={{ ...family, contentGeneration: 1 }} controls={{ ...controls, contentGeneration: 1, dailyTimeLimit: 45 }} />);
    expect(screen.getByRole('slider')).toHaveProperty('value', '45');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', false);
  });
});
