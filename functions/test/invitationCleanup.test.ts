import { describe, expect, it } from 'vitest';
import {
  activeInviteMatches,
  canRemovePendingMember,
  isAssociatedPendingMember,
  removeAssociatedPendingMember,
} from '../src/invitationCleanup';

describe('expired invitation cleanup guards', () => {
  it('matches only the active pointer for the same token and pending member', () => {
    const active = { tokenHash: 'old-token', pendingMemberId: 'invite_old' };
    expect(activeInviteMatches(active, 'old-token', 'invite_old')).toBe(true);
    expect(activeInviteMatches(active, 'new-token', 'invite_old')).toBe(false);
    expect(activeInviteMatches(active, 'old-token', 'invite_new')).toBe(false);
  });

  it('preserves a pending identity reused by a newer active invitation', () => {
    const newer = { tokenHash: 'new-token', pendingMemberId: 'invite_shared' };
    expect(canRemovePendingMember(newer, 'old-token', 'invite_shared')).toBe(false);
    expect(canRemovePendingMember(newer, 'old-token', 'invite_old')).toBe(true);
    expect(canRemovePendingMember(undefined, 'old-token', 'invite_old')).toBe(true);
  });

  it('matches only the exact pending parent identity', () => {
    const pending = { id: 'invite_1', role: 'parent', status: 'pending', email: ' Parent@Example.com ' };
    expect(isAssociatedPendingMember(pending, 'invite_1', 'parent@example.com')).toBe(true);
    expect(isAssociatedPendingMember({ ...pending, status: 'active' }, 'invite_1', 'parent@example.com')).toBe(false);
    expect(isAssociatedPendingMember({ ...pending, id: 'adult_uid' }, 'invite_1', 'parent@example.com')).toBe(false);
  });

  it('removes the expired placeholder without touching an accepted adult or newer invite', () => {
    const members = [
      { id: 'invite_old', role: 'parent', status: 'pending', email: 'parent@example.com' },
      { id: 'accepted_uid', role: 'parent', status: 'active', email: 'parent@example.com' },
      { id: 'invite_new', role: 'parent', status: 'pending', email: 'parent@example.com' },
    ];
    const result = removeAssociatedPendingMember(members, 'invite_old', 'parent@example.com');
    expect(result.removed).toBe(true);
    expect(result.members.map(member => member.id)).toEqual(['accepted_uid', 'invite_new']);
  });
});
