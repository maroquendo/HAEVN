import { beforeEach, describe, expect, it, vi } from 'vitest';

const { familyGet, notify } = vi.hoisted(() => ({ familyGet: vi.fn(), notify: vi.fn(async () => undefined) }));
vi.mock('../src/admin', () => ({ adminDb: { doc: () => ({ get: familyGet }) }, adminStorage: {}, adminAuth: {}, adminAppCheck: {} }));
vi.mock('../src/notifications', () => ({ sendFamilyNotification: notify }));
import { dispatchContentEvent } from '../src/background';
import type { ContentEvent } from '../src/backgroundState';

describe('background content generation guards', () => {
  const event: ContentEvent = { id: 'one', path: 'families/family_1/videos/video_1', type: 'video_created', before: {}, after: { contentGeneration: 1, recipientIds: ['child_1'], title: 'New video' } };
  beforeEach(() => { vi.clearAllMocks(); });
  it('drops queued notifications for an old generation, active reset, or deleted family', async () => {
    for (const state of [{ contentGeneration: 2 }, { contentGeneration: 1, contentResetInProgress: true }, { contentGeneration: 1, deletionPending: true }]) {
      familyGet.mockResolvedValue({ exists: true, get: (key: string) => (state as Record<string, unknown>)[key] });
      await dispatchContentEvent(event);
    }
    familyGet.mockResolvedValue({ exists: false });
    await dispatchContentEvent(event);
    expect(notify).not.toHaveBeenCalled();
  });
  it('preserves the current child recipient scope', async () => {
    familyGet.mockResolvedValue({ exists: true, get: (key: string) => key === 'contentGeneration' ? 1 : undefined });
    await dispatchContentEvent(event);
    expect(notify).toHaveBeenCalledWith('family_1', { roles: ['child'], memberIds: ['child_1'] }, { title: 'A new video is ready', body: 'New video' }, expect.objectContaining({ type: 'video_created' }));
  });
});
