/**
 * Deprecated compatibility facade.
 *
 * Production code uses familyApi and dataRepository directly. This module is
 * intentionally free of Firebase client reads/writes so an old import cannot
 * regain access to legacy aggregate data, global PIN lookups, or private
 * credential documents.
 */
import type { AppData, Family, User } from '../types';
import {
  activateChildSession,
  bootstrapParentFamily,
  checkParentPin,
  configureParentPin,
  createChildProfile,
  deleteAdultMember,
  deleteChildProfile,
  getAuthenticatedSession,
  parentPinIsConfigured,
  resetOwnedFamilyContent,
  resetChildCredential,
  setChildSuspended,
  updateAdultOrChildProfile,
  type ChildLoginCredentials,
} from './familyApi';
import { subscribeToNormalizedFamily, updateFamilyConfiguration } from './dataRepository';
import { sendFamilyInvitation } from './emailService';

const retired = (operation: string, replacement: string): never => {
  throw new Error(`${operation} was retired because it bypassed the normalized security model. ${replacement}`);
};

export const createFamily = async (user: User): Promise<Family> =>
  bootstrapParentFamily(user.name);

/** Email scanning was removed. Membership now comes from the authenticated session. */
export const getFamilyForUser = async (_email?: string): Promise<Family | null> =>
  (await getAuthenticatedSession())?.family || null;

export const inviteMember = async (
  familyId: string,
  email: string,
  role: 'parent' | 'child',
  relationship?: string,
  name?: string
): Promise<User> => {
  const displayName = name?.trim() || email.split('@')[0]?.trim();
  if (role === 'child') {
    return createChildProfile(familyId, displayName, relationship);
  }

  const session = await getAuthenticatedSession();
  if (!session || session.familyId !== familyId) {
    throw new Error('The authenticated parent does not belong to this family.');
  }
  const normalizedEmail = email.trim().toLowerCase();
  const invitation = await sendFamilyInvitation({
    familyId,
    familyName: session.family.name,
    email: normalizedEmail,
    name: displayName,
    relationship,
  });
  if (!invitation.invitationId) {
    throw new Error('The secure invitation could not be created. Please try again online.');
  }
  return {
    id: invitation.invitationId,
    name: displayName,
    avatarUrl: '/apple-touch-icon.png',
    role: 'parent',
    status: 'pending',
    email: normalizedEmail,
    relationship: relationship?.trim() || 'Parent',
  };
};

export const addChildMember = createChildProfile;

/** Full-array aggregate writes can overwrite another device's changes. */
export const updateFamilyData = async (_familyId: string, _data: Partial<AppData>): Promise<never> =>
  retired('updateFamilyData', 'Use the individual saveVideo/saveWish/saveSubscription/saveParentalControls operations.');

export const subscribeToFamily = subscribeToNormalizedFamily;

/** The normalized data subscription needs the authenticated family and user. */
export const subscribeToAppData = (): never =>
  retired('subscribeToAppData', 'Use subscribeToNormalizedData(family, user, callback).');

/** Raw family ids are no longer invitation credentials. */
export const joinFamily = async (_user: User, _familyId: string): Promise<never> =>
  retired('joinFamily', 'Use acceptFamilyInvitation with a server-issued, single-use token.');

export const updateMember = async (
  familyId: string,
  memberId: string,
  updates: Partial<User>
): Promise<void> => {
  const profileUpdates: Pick<Partial<User>, 'name' | 'relationship'> = {};
  if (typeof updates.name === 'string') profileUpdates.name = updates.name;
  if (typeof updates.relationship === 'string') profileUpdates.relationship = updates.relationship;
  if (Object.keys(profileUpdates).length > 0) {
    await updateAdultOrChildProfile(familyId, memberId, profileUpdates);
  }
  if (typeof updates.suspended === 'boolean') {
    await setChildSuspended(familyId, memberId, updates.suspended);
  }
};

export const removeMember = async (familyId: string, memberId: string): Promise<void> => {
  const session = await getAuthenticatedSession();
  if (!session || session.familyId !== familyId) {
    throw new Error('The authenticated parent does not belong to this family.');
  }
  const member = session.family.members.find(item => item.id === memberId);
  if (!member) throw new Error('Family member not found.');
  if (member.role === 'child') {
    await deleteChildProfile(familyId, memberId);
  } else {
    await deleteAdultMember(familyId, memberId);
  }
};

export const updateFamilyTree = async (familyId: string, treeData: Family['treeGraph']): Promise<void> =>
  updateFamilyConfiguration(familyId, { treeGraph: treeData });

export type ChildCredentials = ChildLoginCredentials;

export const verifyChildCredentials = async (
  credentials: ChildCredentials
): Promise<{ user: User; familyId: string } | null> => {
  try {
    return await activateChildSession(credentials);
  } catch (error) {
    const status = typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : 0;
    if ([400, 401, 403].includes(status)) return null;
    throw error;
  }
};

export const resetChildPin = resetChildCredential;
export const suspendChild = async (familyId: string, childId: string): Promise<void> =>
  setChildSuspended(familyId, childId, true);
export const unsuspendChild = async (familyId: string, childId: string): Promise<void> =>
  setChildSuspended(familyId, childId, false);

/** parentId is ignored; the backend derives the parent from the ID token. */
export const setParentPin = async (familyId: string, _parentId: string, pin: string): Promise<void> =>
  configureParentPin(familyId, pin);
export const verifyParentPin = async (
  familyId: string,
  _parentId: string,
  pin: string
): Promise<boolean> => checkParentPin(familyId, pin);
export const hasParentPin = async (familyId: string, _parentId: string): Promise<boolean> =>
  parentPinIsConfigured(familyId);

/** ownerId is ignored; authorization is enforced by Firestore/backend identity. */
export const resetFamilyData = async (familyId: string, _ownerId: string): Promise<void> =>
  { await resetOwnedFamilyContent(familyId); };

export const updateFamilySharingRules = async (
  familyId: string,
  sharingRules: Record<string, string[]>
): Promise<void> => updateFamilyConfiguration(familyId, { sharingRules });
