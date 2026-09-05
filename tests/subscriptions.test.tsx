// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('../services/apiClient', () => ({ apiFetch: apiFetchMock }));

import AddSubscriptionForm from '../components/AddSubscriptionForm';
import SubscriptionsView from '../components/SubscriptionsView';
import {
  getChannelSubscription,
  inferSubscriptionPlatform,
  refreshChannelSubscription,
  resolveChannelMetadata,
} from '../services/subscriptionService';

const legacySubscription = {
  id: 'UC123',
  name: 'Science Kids',
  avatarUrl: 'https://example.com/avatar.png',
  description: 'Friendly science videos.',
};

describe('channel subscriptions', () => {
  beforeEach(() => apiFetchMock.mockReset());
  afterEach(() => cleanup());

  it('infers platform identity and upgrades legacy channel ids', () => {
    expect(inferSubscriptionPlatform('https://www.youtube.com/@science')).toBe('youtube');
    expect(inferSubscriptionPlatform('https://www.tiktok.com/@science')).toBe('tiktok');

    expect(getChannelSubscription(legacySubscription)).toMatchObject({
      channelUrl: 'https://www.youtube.com/channel/UC123',
      platform: 'youtube',
      externalChannelId: 'UC123',
    });
  });

  it('resolves channel metadata through the authenticated backend', async () => {
    apiFetchMock.mockResolvedValue({
      name: 'Science Kids',
      canonicalUrl: 'https://www.youtube.com/@science',
      platform: 'youtube',
      externalChannelId: 'UC123',
    });

    await expect(resolveChannelMetadata('https://youtube.com/@science'))
      .resolves.toMatchObject({ name: 'Science Kids', platform: 'youtube' });
    expect(apiFetchMock).toHaveBeenCalledWith('/api/subscriptions/resolve', expect.any(Object), { auth: true });
  });

  it('adds a manually entered subscription with URL and platform identity', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<AddSubscriptionForm onAddSubscription={onAdd} onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Channel URL'), {
      target: { value: 'https://www.youtube.com/@science' },
    });
    fireEvent.change(screen.getByLabelText('Channel name'), {
      target: { value: 'Science Kids' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    expect(onAdd.mock.calls[0][0]).toMatchObject({
      name: 'Science Kids',
      channelUrl: 'https://www.youtube.com/@science',
      platform: 'youtube',
    });
  });

  it('does not claim unsupported social channels can auto-import', async () => {
    const onAdd = vi.fn();
    render(<AddSubscriptionForm onAddSubscription={onAdd} onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Channel URL'), {
      target: { value: 'https://www.tiktok.com/@science' },
    });
    fireEvent.change(screen.getByLabelText('Channel name'), {
      target: { value: 'Science Clips' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    expect((await screen.findByRole('alert')).textContent).toContain('YouTube channels only');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('refreshes through the family backend and preserves the imported count', async () => {
    apiFetchMock.mockResolvedValue({
      subscription: {
        ...legacySubscription,
        channelUrl: 'https://www.youtube.com/channel/UC123',
        platform: 'youtube',
      },
      videosImported: 2,
      refreshedAt: '2026-08-31T12:00:00.000Z',
    });

    await expect(refreshChannelSubscription('family_1', 'UC123', 7))
      .resolves.toMatchObject({ videosImported: 2 });
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/families/family_1/subscriptions/UC123/refresh',
      { method: 'POST', body: JSON.stringify({ contentGeneration: 7 }) },
      { auth: true }
    );
  });

  it('gives parents working refresh and unsubscribe actions while hiding them from children', async () => {
    const onUnsubscribe = vi.fn().mockResolvedValue(undefined);
    const onRefresh = vi.fn().mockResolvedValue({ videosImported: 2 });
    const { rerender } = render(
      <SubscriptionsView
        subscriptions={[legacySubscription]}
        userRole="parent"
        onAddSubscriptionClick={vi.fn()}
        onUnsubscribe={onUnsubscribe}
        onRefreshSubscription={onRefresh}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('2 new videos added.'));

    fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }));
    await waitFor(() => expect(onUnsubscribe).toHaveBeenCalledWith('UC123'));

    rerender(
      <SubscriptionsView
        subscriptions={[legacySubscription]}
        userRole="child"
        onAddSubscriptionClick={vi.fn()}
        onUnsubscribe={onUnsubscribe}
        onRefreshSubscription={onRefresh}
      />
    );
    expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull();
    expect(screen.queryByText('Add Channel')).toBeNull();
  });
});
