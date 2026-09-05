import { describe, expect, it } from 'vitest';
import {
  FAMILY_SUBCOLLECTIONS,
  activeOtherAdultIds,
  childAuthUids,
  confirmationMatches,
} from '../src/familyDeletion';

describe('owner family deletion guards', () => {
  it('requires the exact family name or the explicit DELETE sentinel', () => {
    expect(confirmationMatches('The Rivera Family', 'The Rivera Family')).toBe(true);
    expect(confirmationMatches('The Rivera Family', '  DELETE  ')).toBe(true);
    expect(confirmationMatches('The Rivera Family', 'the rivera family')).toBe(false);
    expect(confirmationMatches('The Rivera Family', '')).toBe(false);
  });

  it('blocks any other active adult while ignoring children and pending invitations', () => {
    const members = [
      { id: 'owner', role: 'parent', status: 'active' },
      { id: 'adult', role: 'parent', status: 'active' },
      { id: 'adult', role: 'parent', status: 'active' },
      { id: 'invite', role: 'parent', status: 'pending' },
      { id: 'child', role: 'child', status: 'active' },
    ];
    expect(activeOtherAdultIds(members, 'owner')).toEqual(['adult']);
    expect(activeOtherAdultIds(members.filter(member => member.id !== 'adult'), 'owner')).toEqual([]);
  });

  it('collects stable child Auth identities for retry after member documents are gone', () => {
    expect(childAuthUids([
      { id: 'one', authUid: 'managed-one', role: 'child' },
      { id: 'two', role: 'child' },
      { id: 'adult', role: 'parent' },
      { id: 'again', authUid: 'managed-one', role: 'child' },
    ])).toEqual(['managed-one', 'child_two']);
  });

  it('enumerates normalized, server-only, and legacy family collections explicitly', () => {
    expect(FAMILY_SUBCOLLECTIONS).toEqual(expect.arrayContaining([
      'members',
      'privateCredentials',
      'private',
      'notificationTokens',
      'videos',
      'playback',
      'usage',
      'wishes',
      'subscriptions',
      'settings',
      'data',
    ]));
  });
});
