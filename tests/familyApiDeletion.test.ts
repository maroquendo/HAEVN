// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());

vi.mock('../services/apiClient', () => ({
  apiFetch,
  ApiError: class ApiError extends Error {
    status = 500;
  },
}));

vi.mock('../services/firebase', () => ({
  auth: { currentUser: { uid: 'owner-1' } },
  signInChildWithCustomToken: vi.fn(),
}));

import {
  deleteFamilySubscription,
  deleteFamilyVideo,
  deleteFamilyWish,
  deleteOwnedFamily,
  resetOwnedFamilyContent,
} from '../services/familyApi';

describe('family deletion API client', () => {
  beforeEach(() => {
    apiFetch.mockReset().mockResolvedValue({ deleted: true });
    localStorage.clear();
  });

  it('sends the owner confirmation only to the authenticated destructive endpoint', async () => {
    await deleteOwnedFamily('family/with space', '  DELETE  ');

    expect(apiFetch).toHaveBeenCalledWith('/api/families/family%2Fwith%20space/account', {
      method: 'DELETE',
      body: JSON.stringify({ confirmation: 'DELETE' }),
    }, { auth: true, timeoutMs: 10 * 60 * 1_000 });
  });

  it('propagates failures instead of reporting a partial success', async () => {
    apiFetch.mockRejectedValueOnce(new Error('Other active adults must be removed first.'));
    await expect(deleteOwnedFamily('family-1', 'Family')).rejects.toThrow('active adults');
  });

  it('sends generation-checked content deletes through authenticated APIs', async () => {
    await deleteFamilyVideo('family-1', 'video/1', 4);
    await deleteFamilyWish('family-1', 'wish 1', 4);
    await deleteFamilySubscription('family-1', 'UC/123', 4);

    expect(apiFetch.mock.calls).toEqual([
      ['/api/families/family-1/videos/video%2F1', {
        method: 'DELETE',
        body: JSON.stringify({ contentGeneration: 4 }),
      }],
      ['/api/families/family-1/wishes/wish%201', {
        method: 'DELETE',
        body: JSON.stringify({ contentGeneration: 4 }),
      }],
      ['/api/families/family-1/subscriptions/UC%2F123', {
        method: 'DELETE',
        body: JSON.stringify({ contentGeneration: 4 }),
      }],
    ]);
  });

  it('reuses a durable reset request id after an uncertain failure', async () => {
    apiFetch.mockRejectedValueOnce(new TypeError('network response lost'));
    await expect(resetOwnedFamilyContent('family-1')).rejects.toThrow('network response lost');
    const firstBody = JSON.parse(apiFetch.mock.calls[0][1].body);
    expect(firstBody.confirmation).toBe('RESET');
    expect(firstBody.requestId).toMatch(/^[0-9a-f-]{36}$/);

    apiFetch.mockResolvedValueOnce({ reset: true, contentGeneration: 5 });
    await expect(resetOwnedFamilyContent('family-1')).resolves.toBe(5);
    const retryBody = JSON.parse(apiFetch.mock.calls[1][1].body);
    expect(retryBody.requestId).toBe(firstBody.requestId);
    expect(localStorage.getItem('haevn_content_reset_request:family-1')).toBeNull();
  });
});
