// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ api: vi.fn(), allowed: true, user: { uid: 'parent-one', getIdToken: async () => 'parent-token' } }));
vi.mock('../services/firebase', () => ({ auth: { get currentUser() { return state.user; } }, isOfflineAuthAllowed: () => state.allowed, signInChildWithCustomToken: vi.fn() }));
vi.mock('../services/apiClient', () => ({ apiFetch: state.api, ApiError: class ApiError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } } }));
import { getAuthenticatedSession } from '../services/familyApi';
import { ApiError } from '../services/apiClient';
const member = { id: 'parent-one', name: 'Parent', role: 'parent', status: 'active', avatarUrl: '' };
const session = { familyId: 'family-one', member, role: 'parent', family: { id: 'family-one', members: [member] } };
beforeEach(() => { localStorage.clear(); state.api.mockReset(); state.allowed = true; });
describe('offline family session', () => {
  it('retains a verified family session during network failure so App can load its saved data', async () => {
    state.api.mockResolvedValueOnce({ session });
    expect(await getAuthenticatedSession()).toEqual(session);
    state.api.mockRejectedValueOnce(new TypeError('Network unavailable'));
    expect(await getAuthenticatedSession()).toEqual(session);
  });
  it('never uses the family cache after explicit server rejection or an expired auth lease', async () => {
    state.api.mockResolvedValueOnce({ session }); await getAuthenticatedSession();
    state.allowed = false; state.api.mockRejectedValueOnce(new TypeError('Network unavailable'));
    await expect(getAuthenticatedSession()).rejects.toThrow('Network unavailable');
    state.allowed = true; state.api.mockRejectedValueOnce(new ApiError('Removed from family', 403));
    await expect(getAuthenticatedSession()).rejects.toThrow('Removed from family');
    expect(localStorage.getItem('haevn_local_family_session_v1')).toBeNull();
  });
});
