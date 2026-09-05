import { describe, expect, it, vi } from 'vitest';
import {
  sendSubscriptionRefreshNotification,
  sendVideoCreatedNotification,
  subscriptionRefreshHasNewVideos,
} from '../src/triggers';

describe('notification trigger handlers', () => {
  it('suppresses individual pushes for subscription-imported videos', async () => {
    const notify = vi.fn(async () => undefined);

    await sendVideoCreatedNotification('family_1', 'video_1', {
      title: 'Imported video',
      importedFrom: 'subscription',
      recipientIds: ['child_1'],
    }, notify);

    expect(notify).not.toHaveBeenCalled();
  });

  it('still sends one recipient-scoped push for an individually added video', async () => {
    const notify = vi.fn(async () => undefined);

    await sendVideoCreatedNotification('family_1', 'video_1', {
      title: 'Family video',
      recipientIds: ['child_1', 'child_1', ' child_2 ', 123],
    }, notify);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'family_1',
      { roles: ['child'], memberIds: ['child_1', 'child_2'] },
      { title: 'A new video is ready', body: 'Family video' },
      { type: 'video_created', videoId: 'video_1', link: '/' }
    );
  });

  it('sends exactly one digest after a refresh imports videos', async () => {
    const notify = vi.fn(async () => undefined);
    const before = { lastRefreshedAt: '2026-08-30T10:00:00.000Z' };
    const after = {
      lastRefreshedAt: '2026-08-31T10:00:00.000Z',
      lastVideosImported: 3,
      name: 'Science Lab',
      recipientIds: ['child_1', 'child_1', ' child_2 '],
    };

    await sendSubscriptionRefreshNotification(
      'family_1',
      'subscription_1',
      before,
      after,
      notify
    );

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'family_1',
      { roles: ['child'], memberIds: ['child_1', 'child_2'] },
      {
        title: 'New subscription videos',
        body: '3 new videos from Science Lab.',
      },
      {
        type: 'subscription_refreshed',
        subscriptionId: 'subscription_1',
        videosImported: '3',
        link: '/?view=subscriptions',
      }
    );
  });

  it('uses the family-wide child audience for legacy subscriptions with no recipient list', async () => {
    const notify = vi.fn(async () => undefined);
    await sendSubscriptionRefreshNotification(
      'family_1',
      'subscription_1',
      { lastRefreshedAt: 'old' },
      { lastRefreshedAt: 'new', lastVideosImported: 1, name: 'Math Club' },
      notify
    );

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'family_1',
      { roles: ['child'] },
      { title: 'New subscription video', body: '1 new video from Math Club.' },
      {
        type: 'subscription_refreshed',
        subscriptionId: 'subscription_1',
        videosImported: '1',
        link: '/?view=subscriptions',
      }
    );
  });

  it('does nothing for unrelated edits, empty refreshes, invalid counts, or no recipients', async () => {
    const notify = vi.fn(async () => undefined);
    const refresh = '2026-08-31T10:00:00.000Z';
    const noOpCases = [
      [{ lastRefreshedAt: refresh }, { lastRefreshedAt: refresh, lastVideosImported: 2, recipientIds: ['child_1'] }],
      [{ lastRefreshedAt: 'old' }, { lastRefreshedAt: refresh, lastVideosImported: 0, recipientIds: ['child_1'] }],
      [{ lastRefreshedAt: 'old' }, { lastRefreshedAt: refresh, lastVideosImported: Number.NaN, recipientIds: ['child_1'] }],
      [{ lastRefreshedAt: 'old' }, { lastRefreshedAt: refresh, lastVideosImported: 1.5, recipientIds: ['child_1'] }],
      [{ lastRefreshedAt: 'old' }, { lastRefreshedAt: refresh, lastVideosImported: '2', recipientIds: ['child_1'] }],
      [{ lastRefreshedAt: 'old' }, { lastRefreshedAt: refresh, lastVideosImported: 2, recipientIds: [] }],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>;

    for (const [before, after] of noOpCases) {
      await sendSubscriptionRefreshNotification(
        'family_1',
        'subscription_1',
        before,
        after,
        notify
      );
    }

    expect(notify).not.toHaveBeenCalled();
  });

  it('compares Firestore-like timestamps by value instead of object identity', () => {
    const timestamp = (millis: number) => ({ toMillis: () => millis });
    expect(subscriptionRefreshHasNewVideos(
      { lastRefreshedAt: timestamp(1000) },
      { lastRefreshedAt: timestamp(1000), lastVideosImported: 1 }
    )).toBe(false);
    expect(subscriptionRefreshHasNewVideos(
      { lastRefreshedAt: timestamp(1000) },
      { lastRefreshedAt: timestamp(2000), lastVideosImported: 1 }
    )).toBe(true);
  });
});
