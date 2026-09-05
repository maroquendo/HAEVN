// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

vi.mock('../services/apiClient', () => ({
  apiFetch: apiFetchMock,
  getConfiguredMediaApiBaseUrl: () => 'https://media.example.test',
}));

import {
  downloadCleanMedia,
  extractMediaMetadata,
  getCachedContentGeneration,
  getCachedFamilyId,
  getMediaReferenceFromUrl,
  refreshCleanMediaUrl,
} from '../services/mediaApi';

describe('media API client', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    window.localStorage.clear();
  });

  it('reads only a valid cached family id', () => {
    expect(getCachedFamilyId()).toBeUndefined();
    window.localStorage.setItem('haevn_offline_family_meta', '{not json');
    expect(getCachedFamilyId()).toBeUndefined();
    window.localStorage.setItem(
      'haevn_offline_family_meta',
      JSON.stringify({ id: 'family_123', name: 'Smith', contentGeneration: 3 })
    );
    expect(getCachedFamilyId()).toBe('family_123');
    expect(getCachedContentGeneration()).toBe(3);
  });

  it('uses the authenticated configured media service for metadata', async () => {
    apiFetchMock.mockResolvedValue({ success: true, videoId: 'video-1' });

    await extractMediaMetadata('https://youtu.be/gBq2H2a5_5k', 'family_123', 4);

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/haevn/extract',
      {
        method: 'POST',
        body: JSON.stringify({
          url: 'https://youtu.be/gBq2H2a5_5k',
          family_id: 'family_123',
          contentGeneration: 4,
        }),
      },
      {
        auth: true,
        baseUrl: 'https://media.example.test',
        timeoutMs: 55_000,
      }
    );
  });

  it('sends a family routing hint and requests durable object storage', async () => {
    apiFetchMock.mockResolvedValue({ success: true, videoUrl: 'https://storage.test/video' });

    await downloadCleanMedia('https://youtu.be/gBq2H2a5_5k', 'family_123', 5);

    const [, request, options] = apiFetchMock.mock.calls[0];
    expect(JSON.parse(request.body)).toEqual({
      url: 'https://youtu.be/gBq2H2a5_5k',
      family_id: 'family_123',
      contentGeneration: 5,
      upload_to_firebase: true,
    });
    expect(options).toMatchObject({
      auth: true,
      baseUrl: 'https://media.example.test',
    });
  });

  it('refreshes a saved video through its bound media reference', async () => {
    apiFetchMock.mockResolvedValue({
      success: true,
      videoUrl: 'https://storage.test/short-lived',
    });

    await refreshCleanMediaUrl('family_123/video.mp4', 'share_123', 6);

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/haevn/media-url',
      {
        method: 'POST',
        body: JSON.stringify({
          media_reference: 'family_123/video.mp4',
          video_id: 'share_123',
          contentGeneration: 6,
        }),
      },
      expect.objectContaining({ auth: true, baseUrl: 'https://media.example.test' })
    );
  });

  it('derives only path-safe media references from legacy URLs', () => {
    expect(
      getMediaReferenceFromUrl(
        'https://firebasestorage.googleapis.com/v0/b/bucket/o/'
          + 'families%2Ffamily_123%2Fmedia%2Fvideo_1.mp4?alt=media&token=legacy'
      )
    ).toBe('family_123/video_1.mp4');
    expect(
      getMediaReferenceFromUrl('https://media.test/media/family_123/video_1.mp4?token=short')
    ).toBe('family_123/video_1.mp4');
    expect(getMediaReferenceFromUrl('https://evil.test/media/../secret.mp4')).toBeUndefined();
  });
});
