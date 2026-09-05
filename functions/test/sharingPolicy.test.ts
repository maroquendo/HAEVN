import { describe, expect, it } from 'vitest';
import { permittedRecipientIds } from '../src/sharingPolicy';

describe('sharing policy for automatic imports', () => {
  const children = ['child-a', 'child-b'];
  it('preserves the owner and unconfigured sender defaults', () => {
    expect(permittedRecipientIds({ ownerId: 'owner', sharingRules: { owner: [] } }, 'owner', children)).toEqual(children);
    expect(permittedRecipientIds({ ownerId: 'owner' }, 'adult', children)).toEqual(children);
  });
  it('honors a restricted or fully disabled adult during unattended refresh', () => {
    expect(permittedRecipientIds({ sharingRules: { adult: ['child-b'] } }, 'adult', children)).toEqual(['child-b']);
    expect(permittedRecipientIds({ sharingRules: { adult: [] } }, 'adult', children)).toEqual([]);
  });
  it('fails closed on malformed explicit policy and removes duplicates', () => {
    expect(permittedRecipientIds({ sharingRules: { adult: 'child-a' } }, 'adult', children)).toEqual([]);
    expect(permittedRecipientIds({ sharingRules: [] }, 'adult', children)).toEqual([]);
    expect(permittedRecipientIds({}, 'adult', ['child-a', 'child-a'])).toEqual(['child-a']);
  });
});
