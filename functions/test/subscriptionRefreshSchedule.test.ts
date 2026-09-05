import { describe, expect, it, vi } from 'vitest';
import {
  automaticSubscriptionRefreshIsDue,
  runAutomaticRefreshCandidates,
} from '../src/subscriptionRefreshSchedule';

const candidate = (id: number, data: Record<string, unknown> = {}) => ({
  path: `families/family_${id}/subscriptions/sub_${id}`,
  familyId: `family_${id}`,
  subscriptionId: `sub_${id}`,
  data,
});

describe('automatic subscription refresh scheduling', () => {
  it('treats never-refreshed and sufficiently old subscriptions as due', () => {
    const now = Date.parse('2026-08-31T12:00:00.000Z');
    expect(automaticSubscriptionRefreshIsDue({}, now)).toBe(true);
    expect(automaticSubscriptionRefreshIsDue({ lastRefreshedAt: '2026-08-31T05:00:00.000Z' }, now)).toBe(true);
    expect(automaticSubscriptionRefreshIsDue({ lastRefreshedAt: '2026-08-31T10:00:00.000Z' }, now)).toBe(false);
  });

  it('caps each run and isolates a failed subscription from later candidates', async () => {
    const refresh = vi.fn(async (_familyId: string, subscriptionId: string) => {
      if (subscriptionId === 'sub_2') throw new Error('bad provider');
    });
    const reportError = vi.fn();
    const candidates = Array.from({ length: 12 }, (_, index) => candidate(index + 1));

    await expect(runAutomaticRefreshCandidates(candidates, refresh, Date.now(), reportError)).resolves.toEqual({
      attempted: 10,
      succeeded: 9,
      failed: 1,
    });
    expect(refresh).toHaveBeenCalledTimes(10);
    expect(refresh).toHaveBeenCalledWith('family_3', 'sub_3', 0);
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it('skips recent candidates without spending a refresh attempt', async () => {
    const now = Date.parse('2026-08-31T12:00:00.000Z');
    const refresh = vi.fn(async () => undefined);
    const outcome = await runAutomaticRefreshCandidates([
      candidate(1, { lastRefreshedAt: '2026-08-31T11:00:00.000Z' }),
      candidate(2, { contentGeneration: 7 }),
    ], refresh, now);

    expect(outcome).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(refresh).toHaveBeenCalledWith('family_2', 'sub_2', 7);
  });
});
