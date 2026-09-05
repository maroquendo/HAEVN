// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackProgressUpdate } from '../types';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  signInChildWithCustomToken: vi.fn(),
}));

vi.mock('../services/firebase', () => ({
  auth: { currentUser: { uid: 'child-auth-1' } },
  signInChildWithCustomToken: mocks.signInChildWithCustomToken,
}));

vi.mock('../services/apiClient', () => {
  class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public code?: string,
      public details?: unknown
    ) {
      super(message);
    }
  }
  return { ApiError, apiFetch: mocks.apiFetch };
});

import { ApiError } from '../services/apiClient';
import { flushPendingPlaybackProgress, persistPlaybackProgress } from '../services/familyApi';

const update: PlaybackProgressUpdate = {
  eventId: 'event-one',
  videoId: 'video-one',
  childId: 'child-one',
  watchedSecondsDelta: 15,
  positionSeconds: 30,
  totalDuration: 120,
  status: 'in_progress',
  occurredAt: '2026-08-31T12:00:00.000Z',
};

const result = {
  totalUsageSeconds: 45,
  locked: false,
  reason: null,
  date: '2026-08-31',
};

describe('durable playback progress queue', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.apiFetch.mockReset();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes a queued event only after the backend accepts it', async () => {
    mocks.apiFetch.mockResolvedValue(result);
    await expect(persistPlaybackProgress('family-one', update)).resolves.toEqual(result);
    expect(localStorage.getItem('haevn_pending_playback:family-one:child-auth-1')).toBeNull();

    const sent = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(sent.eventId).toBe('event-one');
  });

  it('keeps transient failures across reload and replays the identical event', async () => {
    vi.useFakeTimers();
    mocks.apiFetch.mockRejectedValue(new ApiError('offline', 503));
    const request = persistPlaybackProgress('family-one', update);
    const rejection = expect(request).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await rejection;

    const stored = JSON.parse(localStorage.getItem('haevn_pending_playback:family-one:child-auth-1') || '[]');
    expect(stored).toHaveLength(1);
    expect(stored[0].eventId).toBe('event-one');

    vi.useRealTimers();
    mocks.apiFetch.mockReset().mockResolvedValue(result);
    await expect(flushPendingPlaybackProgress('family-one')).resolves.toBe(1);
    expect(localStorage.getItem('haevn_pending_playback:family-one:child-auth-1')).toBeNull();
    expect(JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string).eventId).toBe('event-one');
  });

  it('drops a permanent validation failure so it cannot poison future startup', async () => {
    mocks.apiFetch.mockRejectedValue(new ApiError('invalid', 400));
    await expect(persistPlaybackProgress('family-one', update)).rejects.toMatchObject({ status: 400 });
    expect(localStorage.getItem('haevn_pending_playback:family-one:child-auth-1')).toBeNull();
  });

  it('creates a valid UUID when randomUUID is unavailable', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xab);
        return bytes;
      },
    });
    mocks.apiFetch.mockResolvedValue(result);

    await persistPlaybackProgress('family-one', { ...update, eventId: undefined });
    const sent = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(sent.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('queues immediately but sends progress events in their original order', async () => {
    let resolveFirst!: (value: typeof result) => void;
    mocks.apiFetch
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(result);

    const first = persistPlaybackProgress('family-one', { ...update, eventId: crypto.randomUUID() });
    const second = persistPlaybackProgress('family-one', {
      ...update,
      eventId: crypto.randomUUID(),
      watchedSecondsDelta: 4,
      positionSeconds: 34,
    });
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));

    const stored = JSON.parse(localStorage.getItem('haevn_pending_playback:family-one:child-auth-1') || '[]');
    expect(stored).toHaveLength(2);

    resolveFirst(result);
    await first;
    await second;
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mocks.apiFetch.mock.calls[1][1].body as string)).toMatchObject({
      watchedSecondsDelta: 4,
      positionSeconds: 34,
    });
  });
});
