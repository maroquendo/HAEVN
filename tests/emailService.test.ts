// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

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
  return { ApiError, apiFetch: apiFetchMock };
});

import { ApiError } from '../services/apiClient';
import {
  acceptFamilyInvitation,
  generateTokenInviteLink,
  getFamilyInvitation,
  sendFamilyInvitation,
} from '../services/emailService';

describe('family invitation service', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('creates and delivers a server-issued expiring invitation', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    apiFetchMock.mockResolvedValue({
      invitationId: 'invite-1',
      inviteUrl: 'https://gotohaevn.com/?invite_token=signed-token',
      expiresAt,
      deliveryStatus: 'sent',
    });

    const result = await sendFamilyInvitation({
      familyId: 'family-1',
      email: ' Parent2@Example.com ',
      familyName: 'The Family',
      expiresInHours: 1000,
    });

    expect(result).toMatchObject({ invitationId: 'invite-1', deliveryStatus: 'sent', expiresAt });
    expect(apiFetchMock).toHaveBeenCalledWith('/api/invitations', {
      method: 'POST',
      body: JSON.stringify({
        familyId: 'family-1',
        email: 'parent2@example.com',
        familyName: 'The Family',
        relationship: undefined,
        expiresInHours: 168,
      }),
    }, { auth: true });
  });

  it('offers mailto only when automatic delivery fails or the backend is unavailable', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    apiFetchMock.mockResolvedValueOnce({
      invitationId: 'invite-2',
      inviteUrl: 'https://gotohaevn.com/?invite_token=secure',
      expiresAt,
      deliveryStatus: 'failed',
    });

    const deliveryFailure = await sendFamilyInvitation({
      familyId: 'family-1', email: 'adult@example.com', familyName: 'Family',
    });
    expect(deliveryFailure.mailtoUrl).toContain('invite_token%3Dsecure');

    apiFetchMock.mockRejectedValueOnce(new ApiError('unavailable', 503));
    const outage = await sendFamilyInvitation({
      familyId: 'family-1', email: 'adult@example.com', familyName: 'Family',
    });
    expect(outage.deliveryStatus).toBe('backend-unavailable');
    expect(outage.mailtoUrl).toContain('temporarily%20unavailable');
    expect(outage.inviteUrl).toBeUndefined();
  });

  it('does not bypass authorization errors with a mailto invite', async () => {
    apiFetchMock.mockRejectedValue(new ApiError('forbidden', 403));

    await expect(sendFamilyInvitation({
      familyId: 'family-1', email: 'adult@example.com', familyName: 'Family',
    })).rejects.toThrow('forbidden');
  });

  it('builds acceptance links from opaque server tokens', () => {
    const link = new URL(generateTokenInviteLink(' opaque-token '));
    expect(link.searchParams.get('invite_token')).toBe('opaque-token');
  });

  it('previews publicly and accepts only through the authenticated token exchange', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    apiFetchMock
      .mockResolvedValueOnce({
        invitation: { familyName: 'Family', email: 'adult@example.com', relationship: 'Parent', expiresAt },
      })
      .mockResolvedValueOnce({ familyId: 'family-1', family: { id: 'family-1' } });

    await expect(getFamilyInvitation('opaque-token')).resolves.toMatchObject({ familyName: 'Family' });
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/invitations/opaque-token',
      {},
      { auth: false }
    );

    await expect(acceptFamilyInvitation('opaque-token')).resolves.toMatchObject({ familyId: 'family-1' });
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/invitations/opaque-token/accept',
      { method: 'POST' },
      { auth: true }
    );
  });
});
