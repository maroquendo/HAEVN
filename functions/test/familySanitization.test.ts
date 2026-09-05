import { describe, expect, it } from 'vitest';
import { cleanMember, publicFamilyRecord, publicMember } from '../src/family';

describe('family API sanitization', () => {
  it('removes all known legacy credential fields from a family response', () => {
    const family = publicFamilyRecord({
      id: 'family-1',
      name: 'Test family',
      pin: '1234',
      parentPin: '1234',
      parentPins: { parent: '1234' },
      childPins: { child: '5678' },
      pins: ['1234'],
      privateCredentials: { child: '5678' },
      secrets: { pepper: 'secret' },
      schemaVersion: 2,
    });

    expect(family).toEqual({ id: 'family-1', name: 'Test family', schemaVersion: 2 });
  });

  it('does not expose internal member authentication fields', () => {
    const member = publicMember(cleanMember({
      id: 'parent-1',
      name: 'Parent',
      avatarUrl: '',
      role: 'parent',
      status: 'active',
      authUid: 'firebase-uid',
      credentialVersion: 4,
      joinPin: '456789',
      parentPin: '123456',
    }));

    expect(member).toEqual({
      id: 'parent-1',
      name: 'Parent',
      avatarUrl: '',
      role: 'parent',
      status: 'active',
    });
  });
});
