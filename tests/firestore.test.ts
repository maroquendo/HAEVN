// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  activateChildSession: vi.fn(),
  bootstrapParentFamily: vi.fn(),
  checkParentPin: vi.fn(),
  configureParentPin: vi.fn(),
  createChildProfile: vi.fn(),
  deleteAdultMember: vi.fn(),
  deleteChildProfile: vi.fn(),
  getAuthenticatedSession: vi.fn(),
  parentPinIsConfigured: vi.fn(),
  resetChildCredential: vi.fn(),
  setChildSuspended: vi.fn(),
  updateAdultOrChildProfile: vi.fn(),
  resetOwnedFamilyContent: vi.fn(),
  subscribeToNormalizedFamily: vi.fn(),
  updateFamilyConfiguration: vi.fn(),
  sendFamilyInvitation: vi.fn(),
}));

vi.mock('../services/familyApi', () => ({
  activateChildSession: mocks.activateChildSession,
  bootstrapParentFamily: mocks.bootstrapParentFamily,
  checkParentPin: mocks.checkParentPin,
  configureParentPin: mocks.configureParentPin,
  createChildProfile: mocks.createChildProfile,
  deleteAdultMember: mocks.deleteAdultMember,
  deleteChildProfile: mocks.deleteChildProfile,
  getAuthenticatedSession: mocks.getAuthenticatedSession,
  parentPinIsConfigured: mocks.parentPinIsConfigured,
  resetOwnedFamilyContent: mocks.resetOwnedFamilyContent,
  resetChildCredential: mocks.resetChildCredential,
  setChildSuspended: mocks.setChildSuspended,
  updateAdultOrChildProfile: mocks.updateAdultOrChildProfile,
}));

vi.mock('../services/dataRepository', () => ({
  subscribeToNormalizedFamily: mocks.subscribeToNormalizedFamily,
  updateFamilyConfiguration: mocks.updateFamilyConfiguration,
}));

vi.mock('../services/emailService', () => ({
  sendFamilyInvitation: mocks.sendFamilyInvitation,
}));

import {
  addChildMember,
  hasParentPin,
  inviteMember,
  joinFamily,
  resetChildPin,
  setParentPin,
  updateFamilyData,
  updateFamilySharingRules,
  verifyChildCredentials,
  verifyParentPin,
} from '../services/firestore';

const family = {
  id: 'family_1',
  name: 'Test Family',
  avatarUrl: '',
  ownerId: 'parent_1',
  members: [],
};

describe('legacy Firestore compatibility facade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedSession.mockResolvedValue({ familyId: family.id, family });
  });

  it('delegates child creation and credential reset to authenticated server APIs', async () => {
    mocks.createChildProfile.mockResolvedValue({ id: 'child_1', role: 'child', name: 'Kid', joinPin: '123456' });
    mocks.resetChildCredential.mockResolvedValue('654321');

    await expect(addChildMember(family.id, 'Kid', 'Niece')).resolves.toMatchObject({ id: 'child_1' });
    await expect(resetChildPin(family.id, 'child_1')).resolves.toBe('654321');
    expect(mocks.createChildProfile).toHaveBeenCalledWith(family.id, 'Kid', 'Niece');
    expect(mocks.resetChildCredential).toHaveBeenCalledWith(family.id, 'child_1');
  });

  it('requires the backend to verify child credentials and maps authentication failures to null', async () => {
    const credentials = { firstName: '  Kid Name  ', pin: '123456' };
    mocks.activateChildSession.mockResolvedValue({ user: { id: 'child_1' }, familyId: family.id });
    await expect(verifyChildCredentials(credentials)).resolves.toMatchObject({ familyId: family.id });
    expect(mocks.activateChildSession).toHaveBeenCalledWith(credentials);

    mocks.activateChildSession.mockRejectedValue({ status: 401 });
    await expect(verifyChildCredentials(credentials)).resolves.toBeNull();
    mocks.activateChildSession.mockRejectedValue(new Error('network unavailable'));
    await expect(verifyChildCredentials(credentials)).rejects.toThrow('network unavailable');
  });

  it('keeps parent PIN values on authenticated backend endpoints only', async () => {
    mocks.checkParentPin.mockResolvedValue(true);
    mocks.parentPinIsConfigured.mockResolvedValue(true);

    await setParentPin(family.id, 'untrusted-parent-id', '998877');
    await expect(verifyParentPin(family.id, 'untrusted-parent-id', '998877')).resolves.toBe(true);
    await expect(hasParentPin(family.id, 'untrusted-parent-id')).resolves.toBe(true);
    expect(mocks.configureParentPin).toHaveBeenCalledWith(family.id, '998877');
    expect(mocks.checkParentPin).toHaveBeenCalledWith(family.id, '998877');
    expect(mocks.parentPinIsConfigured).toHaveBeenCalledWith(family.id);
  });

  it('creates adult invitations through the expiring server invitation flow', async () => {
    mocks.sendFamilyInvitation.mockResolvedValue({ invitationId: 'invite_1', deliveryStatus: 'sent' });
    const invited = await inviteMember(family.id, ' Adult@Example.com ', 'parent', 'Aunt', 'Alex');

    expect(mocks.sendFamilyInvitation).toHaveBeenCalledWith({
      familyId: family.id,
      familyName: family.name,
      email: 'adult@example.com',
      name: 'Alex',
      relationship: 'Aunt',
    });
    expect(invited).toMatchObject({
      id: 'invite_1', email: 'adult@example.com', role: 'parent', status: 'pending', relationship: 'Aunt',
    });
  });

  it('delegates sharing configuration without touching embedded members', async () => {
    const sharingRules = { parent_1: ['child_1'] };
    await updateFamilySharingRules(family.id, sharingRules);
    expect(mocks.updateFamilyConfiguration).toHaveBeenCalledWith(family.id, { sharingRules });
  });

  it('explicitly retires unsigned family joins and aggregate appData writes', async () => {
    await expect(joinFamily({ id: 'parent_1' } as never, family.id))
      .rejects.toThrow('server-issued, single-use token');
    await expect(updateFamilyData(family.id, {}))
      .rejects.toThrow('individual saveVideo/saveWish/saveSubscription');
  });

  it('contains no direct Firestore or legacy credential path access', async () => {
    const source = await import('../services/firestore?raw').then(module => module.default as string);
    expect(source).not.toContain('firebase/firestore');
    expect(source).not.toMatch(/privateCredentials|private\/secrets|['"]pins['"]|joinPin\s*===|parentPin\s*===/);
  });
});
