import { Subscription } from '../types';
import { apiFetch } from './apiClient';

export type SubscriptionPlatform =
  | 'youtube'
  | 'instagram'
  | 'tiktok'
  | 'facebook'
  | 'x'
  | 'rss'
  | 'website';

export type ChannelSubscription = Subscription & {
  channelUrl: string;
  platform: SubscriptionPlatform;
  externalChannelId?: string;
  feedUrl?: string;
  lastRefreshedAt?: string;
  lastVideosImported?: number;
};

export interface ChannelMetadata {
  name: string;
  avatarUrl?: string;
  description?: string;
  platform: SubscriptionPlatform;
  externalChannelId?: string;
  canonicalUrl: string;
  feedUrl?: string;
}

export interface SubscriptionRefreshResult {
  subscription: ChannelSubscription;
  videosImported: number;
  refreshedAt: string;
}

export const normalizeChannelUrl = (rawUrl: string): string => {
  const url = new URL(rawUrl.trim());
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Channel URL must use http or https.');
  }
  url.hash = '';
  return url.toString();
};

export const inferSubscriptionPlatform = (rawUrl: string): SubscriptionPlatform => {
  const hostname = new URL(normalizeChannelUrl(rawUrl)).hostname.toLowerCase().replace(/^www\./, '');
  if (hostname === 'youtube.com' || hostname === 'youtu.be') return 'youtube';
  if (hostname === 'instagram.com') return 'instagram';
  if (hostname === 'tiktok.com') return 'tiktok';
  if (hostname === 'facebook.com' || hostname === 'fb.watch') return 'facebook';
  if (hostname === 'x.com' || hostname === 'twitter.com') return 'x';
  if (/rss|feed/.test(hostname)) return 'rss';
  return 'website';
};

/**
 * Upgrade legacy subscriptions to a channel identity without invalidating
 * families that were saved before channelUrl/platform fields existed.
 */
export const getChannelSubscription = (subscription: Subscription): ChannelSubscription => {
  const candidate = subscription as Partial<ChannelSubscription> & Subscription;
  const fallbackUrl = `https://www.youtube.com/channel/${encodeURIComponent(subscription.id)}`;
  const channelUrl = candidate.channelUrl
    ? normalizeChannelUrl(candidate.channelUrl)
    : fallbackUrl;

  return {
    ...subscription,
    channelUrl,
    platform: candidate.platform || inferSubscriptionPlatform(channelUrl),
    externalChannelId: candidate.externalChannelId || subscription.id,
    feedUrl: candidate.feedUrl,
    lastRefreshedAt: candidate.lastRefreshedAt,
  };
};

/** Ask the backend to resolve a public channel URL into canonical metadata. */
export const resolveChannelMetadata = async (channelUrl: string): Promise<ChannelMetadata> => {
  const normalizedUrl = normalizeChannelUrl(channelUrl);
  const response = await apiFetch<ChannelMetadata>('/api/subscriptions/resolve', {
    method: 'POST',
    body: JSON.stringify({ channelUrl: normalizedUrl }),
  }, { auth: true });

  if (!response.name?.trim() || !response.canonicalUrl || !response.platform) {
    throw new Error('The channel metadata service returned an incomplete channel.');
  }

  return {
    ...response,
    name: response.name.trim(),
    canonicalUrl: normalizeChannelUrl(response.canonicalUrl),
  };
};

/** Refresh channel metadata/feed through the authenticated family backend. */
export const refreshChannelSubscription = async (
  familyId: string,
  subscriptionId: string,
  contentGeneration = 0
): Promise<SubscriptionRefreshResult> => {
  if (!familyId.trim() || !subscriptionId.trim()) {
    throw new Error('Family and subscription are required to refresh a channel.');
  }

  const result = await apiFetch<SubscriptionRefreshResult>(
    `/api/families/${encodeURIComponent(familyId)}/subscriptions/${encodeURIComponent(subscriptionId)}/refresh`,
    { method: 'POST', body: JSON.stringify({ contentGeneration }) },
    { auth: true }
  );
  if (!Number.isInteger(result.videosImported) || result.videosImported < 0) {
    throw new Error('The channel refresh service returned an invalid import count.');
  }
  return result;
};
