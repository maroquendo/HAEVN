import { apiFetch, getConfiguredMediaApiBaseUrl } from './apiClient';

export interface MediaMetadataResponse {
  success: boolean;
  videoId: string;
  title: string;
  description: string;
  thumbnailUrl?: string | null;
  duration: number;
  uploader: string;
  originalUrl: string;
}

export interface MediaDownloadResponse {
  success: boolean;
  videoId: string;
  filename: string;
  videoUrl: string;
  localVideoUrl: string;
  storage: 'firebase' | 'local';
  mediaReference: string;
  videoUrlExpiresAt: string;
  familyId: string;
  fileSize: number;
  duration: number;
  cached: boolean;
  contentGeneration?: number;
}

export interface MediaUrlResponse {
  success: boolean;
  mediaReference: string;
  videoUrl: string;
  videoUrlExpiresAt: string;
  storage: 'firebase' | 'local';
  fileSize: number;
  contentGeneration?: number;
}

interface CachedFamilyContext {
  id?: string;
  contentGeneration: number;
}

const getCachedFamilyContext = (): CachedFamilyContext => {
  if (typeof window === 'undefined') return { contentGeneration: 0 };
  try {
    const serializedFamily = window.localStorage.getItem('haevn_offline_family_meta');
    if (!serializedFamily) return { contentGeneration: 0 };
    const family = JSON.parse(serializedFamily) as { id?: unknown; contentGeneration?: unknown };
    return {
      ...(typeof family.id === 'string' && family.id.trim() ? { id: family.id.trim() } : {}),
      contentGeneration: Number.isInteger(family.contentGeneration) && Number(family.contentGeneration) >= 0
        ? Number(family.contentGeneration)
        : 0,
    };
  } catch {
    return { contentGeneration: 0 };
  }
};

/**
 * The current family is cached by the Firestore layer for offline startup. The
 * value is only a routing hint: the media server independently verifies that the
 * signed-in Firebase user belongs to this family before doing any work.
 */
export const getCachedFamilyId = (): string | undefined => {
  return getCachedFamilyContext().id;
};

export const getCachedContentGeneration = (): number => getCachedFamilyContext().contentGeneration;

export const extractMediaMetadata = async (
  url: string,
  familyId = getCachedFamilyId(),
  contentGeneration = getCachedContentGeneration()
): Promise<MediaMetadataResponse> =>
  apiFetch<MediaMetadataResponse>(
    '/api/haevn/extract',
    {
      method: 'POST',
      body: JSON.stringify({
        url,
        ...(familyId ? { family_id: familyId } : {}),
        contentGeneration,
      }),
    },
    {
      auth: true,
      baseUrl: getConfiguredMediaApiBaseUrl(),
      timeoutMs: 55_000,
    }
  );

export const downloadCleanMedia = async (
  url: string,
  familyId = getCachedFamilyId(),
  contentGeneration = getCachedContentGeneration()
): Promise<MediaDownloadResponse> =>
  apiFetch<MediaDownloadResponse>(
    '/api/haevn/download',
    {
      method: 'POST',
      body: JSON.stringify({
        url,
        ...(familyId ? { family_id: familyId } : {}),
        contentGeneration,
        upload_to_firebase: true,
      }),
    },
    {
      auth: true,
      baseUrl: getConfiguredMediaApiBaseUrl(),
      // Processing includes download, SponsorBlock, H.264 normalization, and
      // cloud upload. Keep this slightly above the documented Cloud Run limit.
      timeoutMs: 26 * 60 * 1_000,
    }
  );

/** Exchange a stable, non-secret object reference for a short-lived playback URL. */
export const refreshCleanMediaUrl = async (
  mediaReference: string,
  videoId: string,
  contentGeneration = getCachedContentGeneration()
): Promise<MediaUrlResponse> =>
  apiFetch<MediaUrlResponse>(
    '/api/haevn/media-url',
    {
      method: 'POST',
      body: JSON.stringify({
        media_reference: mediaReference,
        video_id: videoId,
        contentGeneration,
      }),
    },
    {
      auth: true,
      baseUrl: getConfiguredMediaApiBaseUrl(),
      timeoutMs: 30_000,
    }
  );

/** Recover a stable reference from older Firebase/local media URLs during migration. */
export const getMediaReferenceFromUrl = (mediaUrl?: string): string | undefined => {
  if (!mediaUrl) return undefined;
  try {
    const parsed = new URL(mediaUrl, typeof window !== 'undefined' ? window.location.origin : undefined);
    let objectPath = '';
    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      const objectMarker = '/o/';
      const markerIndex = parsed.pathname.indexOf(objectMarker);
      if (markerIndex === -1) return undefined;
      objectPath = decodeURIComponent(parsed.pathname.slice(markerIndex + objectMarker.length));
      const match = objectPath.match(
        /^families\/([A-Za-z0-9_-]{1,128})\/media\/([A-Za-z0-9_-]{1,160}\.mp4)$/
      );
      return match ? `${match[1]}/${match[2]}` : undefined;
    }

    const localMatch = parsed.pathname.match(
      /^\/media\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,160}\.mp4)$/
    );
    return localMatch ? `${localMatch[1]}/${localMatch[2]}` : undefined;
  } catch {
    return undefined;
  }
};
