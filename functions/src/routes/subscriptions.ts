import { createHash } from 'node:crypto';
import { Router } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminDb } from '../admin';
import {
  assertContentDocumentGeneration,
  assertFamilyContentWriteAllowed,
  familyContentGeneration,
} from '../familyContentBarrier';
import { asyncRoute, type AuthenticatedRequest, HttpError, requireAuth, requireFamilyParent } from '../http';
import { consumeFixedWindowQuotas } from '../security';
import { permittedRecipientIds } from '../sharingPolicy';

const router = Router();
const MAX_METADATA_BYTES = 1_000_000;
const MAX_FEED_BYTES = 512_000;
const MAX_FEED_ENTRIES = 30;
const FETCH_TIMEOUT_MS = 8_000;
const YOUTUBE_FEED_PATH = '/feeds/videos.xml';
const YOUTUBE_FEED_HOSTS = new Set(['youtube.com', 'www.youtube.com']);

const requireSubscriptionParent = async (request: AuthenticatedRequest): Promise<{ familyId: string; uid: string }> => {
  const token = request.authToken!;
  const mapping = token.familyId ? null : await adminDb.doc(`users/${token.uid}`).get();
  const familyId = String(token.familyId || mapping?.get('familyId') || '');
  if (!familyId) throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
  await requireFamilyParent(request, familyId);
  return { familyId, uid: token.uid };
};

type SubscriptionPlatform = 'youtube';

export interface YouTubeFeedEntry {
  videoId: string;
  title: string;
  description: string;
  publishedAt: Date;
}

interface PublicFamilyMember {
  id: string;
  name: string;
  avatarUrl: string;
  role: 'parent' | 'child';
  status: 'active';
  relationship?: string;
}

const providers: Array<{ platform: SubscriptionPlatform; hosts: Set<string> }> = [
  { platform: 'youtube', hosts: new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']) },
];

const providerFor = (url: URL): SubscriptionPlatform | null =>
  providers.find(provider => provider.hosts.has(url.hostname.toLowerCase()))?.platform || null;

export const validateProviderUrl = (rawUrl: string, expectedPlatform?: SubscriptionPlatform): URL => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'Enter a valid channel URL.', 'invalid_channel_url');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new HttpError(400, 'Channel URLs must use HTTPS.', 'invalid_channel_url');
  }
  const platform = providerFor(url);
  if (!platform || (expectedPlatform && platform !== expectedPlatform)) {
    throw new HttpError(400, 'That channel provider is not supported.', 'unsupported_channel_provider');
  }
  url.hash = '';
  return url;
};

const decodeHtml = (value: string): string => value
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
  .replace(/\s+/g, ' ')
  .trim();

const decodeXmlText = (value: string): string => value
  .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, '$1')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&quot;/gi, '"')
  .replace(/&apos;|&#39;/gi, "'")
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
    const value = Number.parseInt(code, 16);
    return Number.isFinite(value) && value <= 0x10ffff ? String.fromCodePoint(value) : '';
  })
  .replace(/&#(\d+);/g, (_match, code: string) => {
    const value = Number.parseInt(code, 10);
    return Number.isFinite(value) && value <= 0x10ffff ? String.fromCodePoint(value) : '';
  })
  .replace(/\s+/g, ' ')
  .trim();

const xmlElementText = (xml: string, qualifiedName: string): string => {
  const escaped = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  return match?.[1] ? decodeXmlText(match[1]) : '';
};

export const parseYouTubeAtomFeed = (xml: string, expectedChannelId?: string): YouTubeFeedEntry[] => {
  const results: YouTubeFeedEntry[] = [];
  const seenVideoIds = new Set<string>();
  const entryPattern = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  let entriesInspected = 0;

  while (entriesInspected < MAX_FEED_ENTRIES && (match = entryPattern.exec(xml)) !== null) {
    entriesInspected += 1;
    const entry = match[1];
    const videoId = xmlElementText(entry, 'yt:videoId')
      || xmlElementText(entry, 'id').replace(/^yt:video:/i, '');
    const channelId = xmlElementText(entry, 'yt:channelId');
    if (
      !/^[A-Za-z0-9_-]{6,32}$/.test(videoId)
      || seenVideoIds.has(videoId)
      || (expectedChannelId && channelId !== expectedChannelId)
    ) {
      continue;
    }

    const title = (xmlElementText(entry, 'media:title') || xmlElementText(entry, 'title')).slice(0, 240);
    const publishedValue = xmlElementText(entry, 'published') || xmlElementText(entry, 'updated');
    const publishedAt = new Date(publishedValue);
    if (!title || !publishedValue || Number.isNaN(publishedAt.getTime())) continue;

    seenVideoIds.add(videoId);
    results.push({
      videoId,
      title,
      description: xmlElementText(entry, 'media:description').slice(0, 1_000),
      publishedAt,
    });
  }

  return results;
};

export const validateYouTubeFeedUrl = (rawUrl: string, expectedChannelId?: string): URL => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(422, 'The YouTube feed URL is invalid.', 'invalid_feed_url');
  }

  const channelIds = url.searchParams.getAll('channel_id');
  const onlyAllowedQuery = [...url.searchParams.keys()].every(key => key === 'channel_id');
  if (
    url.protocol !== 'https:'
    || !YOUTUBE_FEED_HOSTS.has(url.hostname.toLowerCase())
    || url.username
    || url.password
    || url.port
    || url.pathname !== YOUTUBE_FEED_PATH
    || channelIds.length !== 1
    || !onlyAllowedQuery
    || !/^[A-Za-z0-9_-]{10,64}$/.test(channelIds[0])
    || (expectedChannelId && channelIds[0] !== expectedChannelId)
  ) {
    throw new HttpError(422, 'The YouTube feed URL is not allowed.', 'invalid_feed_url');
  }

  return new URL(`https://www.youtube.com${YOUTUBE_FEED_PATH}?channel_id=${encodeURIComponent(channelIds[0])}`);
};

const readCappedFeed = async (response: Response): Promise<string> => {
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_FEED_BYTES) {
    throw new HttpError(413, 'The channel feed is too large.', 'feed_too_large');
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_FEED_BYTES) {
      await reader.cancel();
      throw new HttpError(413, 'The channel feed is too large.', 'feed_too_large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
};

export const fetchYouTubeAtomFeed = async (
  rawUrl: string,
  expectedChannelId?: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): Promise<YouTubeFeedEntry[]> => {
  let current = validateYouTubeFeedUrl(rawUrl, expectedChannelId);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    for (let redirectCount = 0; redirectCount <= 2; redirectCount += 1) {
      const response = await fetchImpl(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'HAEVN/1.0 YouTube subscription refresh',
          Accept: 'application/atom+xml,application/xml,text/xml',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location || redirectCount === 2) {
          throw new HttpError(502, 'The channel feed returned an invalid redirect.', 'invalid_feed_redirect');
        }
        current = validateYouTubeFeedUrl(new URL(location, current).toString(), expectedChannelId);
        continue;
      }
      if (!response.ok) {
        throw new HttpError(502, 'The channel feed could not be read.', 'feed_unavailable');
      }
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('xml')) {
        throw new HttpError(422, 'The channel feed did not return XML.', 'invalid_feed_response');
      }
      const entries = parseYouTubeAtomFeed(await readCappedFeed(response), expectedChannelId);
      return entries;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'The channel feed could not be reached.', 'feed_unavailable');
  } finally {
    clearTimeout(timeout);
  }

  throw new HttpError(502, 'The channel feed could not be reached.', 'feed_unavailable');
};

const publicMember = (id: string, data: Record<string, unknown>): PublicFamilyMember => ({
  id,
  name: String(data.name || 'Family member').slice(0, 100),
  avatarUrl: String(data.avatarUrl || ''),
  role: data.role === 'child' ? 'child' : 'parent',
  status: 'active',
  ...(data.relationship ? { relationship: String(data.relationship).slice(0, 50) } : {}),
});

export const selectActiveChildRecipients = (
  memberRecords: Array<{ id: string; data: Record<string, unknown> }>,
  configuredRecipientIds?: Iterable<string> | null
): PublicFamilyMember[] => {
  const configured = configuredRecipientIds ? new Set(configuredRecipientIds) : null;
  return memberRecords
    .filter(member => member.id
      && member.data.role === 'child'
      && member.data.status === 'active'
      && member.data.suspended !== true
      && (!configured || configured.has(member.id)))
    .map(member => publicMember(member.id, member.data));
};

export const feedVideoDocumentId = (subscriptionId: string, sourceVideoId: string): string =>
  `feed_${createHash('sha256').update(`${subscriptionId}\0${sourceVideoId}`, 'utf8').digest('hex').slice(0, 32)}`;

export const selectNewFeedEntries = (
  subscriptionId: string,
  entries: YouTubeFeedEntry[],
  existingSourceVideoIds: Iterable<string>,
  existingDocumentIds: Iterable<string>
): YouTubeFeedEntry[] => {
  const sourceIds = new Set(existingSourceVideoIds);
  const documentIds = new Set(existingDocumentIds);
  return entries.filter(entry => {
    const documentId = feedVideoDocumentId(subscriptionId, entry.videoId);
    if (sourceIds.has(entry.videoId) || documentIds.has(documentId)) return false;
    sourceIds.add(entry.videoId);
    documentIds.add(documentId);
    return true;
  });
};

export const buildImportedVideoRecord = (
  subscriptionId: string,
  entry: YouTubeFeedEntry,
  sender: PublicFamilyMember,
  recipients: PublicFamilyMember[],
  contentGeneration = 0
): Record<string, unknown> => {
  const id = feedVideoDocumentId(subscriptionId, entry.videoId);
  return {
    contentGeneration,
    id,
    sourceVideoId: entry.videoId,
    subscriptionId,
    importedFrom: 'subscription',
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}`,
    title: entry.title,
    summary: entry.description,
    sender,
    senderId: sender.id,
    recipients,
    recipientIds: recipients.map(recipient => recipient.id),
    status: 'unseen',
    watchDuration: 0,
    totalDuration: 0,
    platform: 'youtube',
    embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(entry.videoId)}`,
    thumbnailUrl: `https://i.ytimg.com/vi/${encodeURIComponent(entry.videoId)}/hqdefault.jpg`,
    reactions: { love: 0, dislike: 0 },
    comments: [],
    publishedAt: Timestamp.fromDate(entry.publishedAt),
    createdAt: Timestamp.fromDate(entry.publishedAt),
    importedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
};

const importFeedVideos = async (
  familyId: string,
  subscriptionId: string,
  entries: YouTubeFeedEntry[],
  sender: PublicFamilyMember,
  recipients: PublicFamilyMember[],
  expectedContentGeneration: number,
  expectedSubscriptionUpdateTime?: Timestamp
): Promise<number> => {
  if (entries.length === 0 || recipients.length === 0) return 0;
  const videosRef = adminDb.collection(`families/${familyId}/videos`);
  const sourceVideoIds = entries.map(entry => entry.videoId);
  const deterministicRefs = entries.map(entry => videosRef.doc(feedVideoDocumentId(subscriptionId, entry.videoId)));
  const familyRef = adminDb.doc(`families/${familyId}`);

  return adminDb.runTransaction(async transaction => {
    const [family, subscription, controls, senderRecord, recipientRecords, existingBySource, deterministicDocs] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(familyRef.collection('subscriptions').doc(subscriptionId)),
      transaction.get(familyRef.collection('settings').doc('controls')),
      transaction.get(familyRef.collection('members').doc(sender.id)),
      transaction.getAll(...recipients.map(recipient => familyRef.collection('members').doc(recipient.id))),
      transaction.get(videosRef.where('sourceVideoId', 'in', sourceVideoIds)),
      transaction.getAll(...deterministicRefs),
    ]);
    if (!family.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    assertFamilyContentWriteAllowed(family, expectedContentGeneration);
    if (!subscription.exists || (expectedSubscriptionUpdateTime && !subscription.updateTime?.isEqual(expectedSubscriptionUpdateTime))) {
      throw new HttpError(409, 'The subscription changed during refresh. Try again.', 'subscription_changed');
    }
    if (controls.get('strictPrivacy') !== false) {
      throw new HttpError(409, 'Clean family streams are required before importing this channel.', 'subscription_requires_clean_media');
    }
    if (!senderRecord.exists || senderRecord.get('role') !== 'parent' || senderRecord.get('status') !== 'active' || senderRecord.get('suspended') === true) {
      throw new HttpError(409, 'An active parent is required to refresh this subscription.', 'active_parent_required');
    }
    const allowedIds = permittedRecipientIds(family.data() || {}, sender.id, recipients.map(recipient => recipient.id));
    const liveRecipients = selectActiveChildRecipients(
      recipientRecords.filter(record => record.exists).map(record => ({ id: record.id, data: record.data() || {} })),
      allowedIds
    );
    if (liveRecipients.length === 0) return 0;
    const newEntries = selectNewFeedEntries(
      subscriptionId,
      entries,
      existingBySource.docs.map(item => String(item.get('sourceVideoId') || '')),
      deterministicDocs.filter(item => item.exists).map(item => item.id)
    );

    newEntries.forEach(entry => {
      const documentRef = videosRef.doc(feedVideoDocumentId(subscriptionId, entry.videoId));
      transaction.create(
        documentRef,
        buildImportedVideoRecord(subscriptionId, entry, sender, liveRecipients, expectedContentGeneration)
      );
    });
    return newEntries.length;
  });
};

const metaValue = (html: string, key: string): string | undefined => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return decodeHtml(match[1]);
  }
  return undefined;
};

const readCappedText = async (response: Response): Promise<string> => {
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_METADATA_BYTES) {
    throw new HttpError(413, 'The channel page is too large to inspect.', 'metadata_too_large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_METADATA_BYTES) {
      await reader.cancel();
      throw new HttpError(413, 'The channel page is too large to inspect.', 'metadata_too_large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
};

const fetchProviderPage = async (initialUrl: URL, platform: SubscriptionPlatform): Promise<{ url: URL; html: string }> => {
  let current = initialUrl;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'HAEVN/1.0 channel metadata resolver',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
    } catch {
      throw new HttpError(502, 'The channel provider could not be reached.', 'channel_provider_unavailable');
    } finally {
      clearTimeout(timeout);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || redirectCount === 3) {
        throw new HttpError(502, 'The channel provider returned an invalid redirect.', 'invalid_provider_redirect');
      }
      current = validateProviderUrl(new URL(location, current).toString(), platform);
      continue;
    }
    if (!response.ok) {
      throw new HttpError(422, 'The channel page could not be read.', 'channel_not_resolved');
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('text/html')) {
      throw new HttpError(422, 'The URL does not point to a supported channel page.', 'channel_not_resolved');
    }
    return { url: current, html: await readCappedText(response) };
  }
  throw new HttpError(502, 'The channel provider could not be reached.', 'channel_provider_unavailable');
};

const resolveMetadata = async (rawUrl: string) => {
  const requestedUrl = validateProviderUrl(rawUrl);
  const platform = providerFor(requestedUrl)!;
  const { url, html } = await fetchProviderPage(requestedUrl, platform);
  const titleTag = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
  const name = metaValue(html, 'og:title') || metaValue(html, 'twitter:title') || (titleTag ? decodeHtml(titleTag) : '');
  if (!name) throw new HttpError(422, 'Channel metadata was not found at that URL.', 'channel_not_resolved');

  const channelId = platform === 'youtube'
    ? html.match(/["']channelId["']\s*:\s*["']([^"']+)["']/i)?.[1]
      || url.pathname.match(/^\/channel\/([^/?]+)/i)?.[1]
    : undefined;
  const canonicalHref = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["'][^>]*>/i)?.[1];
  let canonicalUrl = url;
  if (canonicalHref) {
    try {
      canonicalUrl = validateProviderUrl(new URL(decodeHtml(canonicalHref), url).toString(), platform);
    } catch {
      canonicalUrl = url;
    }
  }

  return {
    name: name.slice(0, 160),
    avatarUrl: (metaValue(html, 'og:image') || metaValue(html, 'twitter:image'))?.slice(0, 2_000),
    description: (metaValue(html, 'og:description') || metaValue(html, 'description') || '').slice(0, 500),
    platform,
    ...(channelId ? { externalChannelId: channelId } : {}),
    canonicalUrl: canonicalUrl.toString(),
    ...(channelId ? { feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}` } : {}),
  };
};

router.post('/api/subscriptions/resolve', requireAuth, asyncRoute(async (request, response) => {
  const parsed = z.object({ channelUrl: z.string().trim().min(8).max(2_000) }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Enter a valid channel URL.', 'invalid_request');
  const parent = await requireSubscriptionParent(request);
  await consumeFixedWindowQuotas([
    { scope: `subscription-resolve:${parent.familyId}:${parent.uid}`, limit: 30, windowMs: 10 * 60 * 1000 },
  ]);
  response.json(await resolveMetadata(parsed.data.channelUrl));
}));

export interface SubscriptionRefreshActor {
  uid: string;
  name?: string;
  email?: string;
  picture?: string;
}

export interface SubscriptionRefreshResult {
  subscription: Record<string, unknown> & { id: string };
  videosImported: number;
  refreshedAt: string;
  contentGeneration: number;
}

/** Shared by the parent route and the bounded scheduled refresh worker. */
export const refreshFamilySubscription = async (
  familyId: string,
  subscriptionId: string,
  actor?: SubscriptionRefreshActor,
  expectedContentGeneration?: number
): Promise<SubscriptionRefreshResult> => {
  const familyRef = adminDb.doc(`families/${familyId}`);
  const subscriptionRef = familyRef.collection('subscriptions').doc(subscriptionId);
  const [subscriptionSnap, familySnap, membersSnap, controlsSnap] = await Promise.all([
    subscriptionRef.get(),
    familyRef.get(),
    familyRef.collection('members').get(),
    familyRef.collection('settings').doc('controls').get(),
  ]);
  if (!familySnap.exists || familySnap.get('deletionPending') === true) {
    throw new HttpError(409, 'This family is not available for subscription refresh.', 'family_unavailable');
  }
  const contentGeneration = expectedContentGeneration ?? familyContentGeneration(familySnap);
  assertFamilyContentWriteAllowed(familySnap, contentGeneration);
  if (!subscriptionSnap.exists) throw new HttpError(404, 'Subscription not found.', 'subscription_not_found');
  assertContentDocumentGeneration(subscriptionSnap, contentGeneration);
  if (controlsSnap.get('strictPrivacy') !== false) {
    throw new HttpError(
      409,
      'Automatic channel imports are paused while Strict Privacy is enabled because imported videos do not yet have a clean family stream.',
      'subscription_requires_clean_media'
    );
  }
  const channelUrl = String(subscriptionSnap.get('channelUrl') || subscriptionSnap.get('canonicalUrl') || '');
  if (!channelUrl) throw new HttpError(422, 'This subscription needs a channel URL before it can refresh.', 'channel_url_missing');

  const metadata = await resolveMetadata(channelUrl);
  const normalizedMemberRecords = membersSnap.docs.map(member => ({ id: member.id, data: member.data() }));
  const legacyMemberRecords = Array.isArray(familySnap.get('members'))
    ? (familySnap.get('members') as Array<Record<string, unknown>>).map(member => ({
      id: String(member.id || ''),
      data: member,
    }))
    : [];
  const memberRecords = normalizedMemberRecords.length > 0 ? normalizedMemberRecords : legacyMemberRecords;
  const configuredRecipientIds = Array.isArray(subscriptionSnap.get('recipientIds'))
    ? new Set((subscriptionSnap.get('recipientIds') as unknown[]).map(String))
    : null;
  const ownerId = String(familySnap.get('ownerId') || '');
  // Preserve the original adult's permission scope during scheduled refresh;
  // attributing every import to the owner would bypass the sharing matrix.
  const senderId = String(subscriptionSnap.get('createdBy') || ownerId || actor?.uid || '');
  const senderRecord = memberRecords.find(member => member.id === senderId
    && member.data.role === 'parent'
    && member.data.status === 'active'
    && member.data.suspended !== true);
  const sender = senderRecord && publicMember(senderRecord.id, senderRecord.data);
  if (!sender) throw new HttpError(409, 'An active parent is required to refresh this subscription.', 'active_parent_required');
  const activeChildren = selectActiveChildRecipients(memberRecords, permittedRecipientIds(
    familySnap.data() || {}, sender.id,
    selectActiveChildRecipients(memberRecords, configuredRecipientIds).map(member => member.id)
  ));

  let videosImported = 0;
  let feedUrl = metadata.feedUrl || String(subscriptionSnap.get('feedUrl') || '');
  if (metadata.platform === 'youtube') {
    const channelId = metadata.externalChannelId || String(subscriptionSnap.get('externalChannelId') || '');
    if (!channelId) {
      throw new HttpError(422, 'A YouTube channel id is required to refresh this subscription.', 'channel_id_missing');
    }
    feedUrl = String(subscriptionSnap.get('feedUrl') || metadata.feedUrl
      || `https://www.youtube.com${YOUTUBE_FEED_PATH}?channel_id=${encodeURIComponent(channelId)}`);
    const validatedFeedUrl = validateYouTubeFeedUrl(feedUrl, channelId);
    const feedEntries = await fetchYouTubeAtomFeed(validatedFeedUrl.toString(), channelId);
    videosImported = await importFeedVideos(
      familyId,
      subscriptionId,
      feedEntries,
      sender,
      activeChildren,
      contentGeneration,
      subscriptionSnap.updateTime
    );
    feedUrl = validatedFeedUrl.toString();
  }

  const refreshedAt = new Date().toISOString();
  const subscription = {
    ...subscriptionSnap.data(),
    contentGeneration,
    ...metadata,
    channelUrl: metadata.canonicalUrl,
    ...(feedUrl ? { feedUrl } : {}),
    lastRefreshedAt: refreshedAt,
  };
  await adminDb.runTransaction(async transaction => {
    const [latestFamily, latestSubscription] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(subscriptionRef),
    ]);
    if (!latestFamily.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    assertFamilyContentWriteAllowed(latestFamily, contentGeneration);
    if (!latestSubscription.exists) throw new HttpError(404, 'Subscription not found.', 'subscription_not_found');
    assertContentDocumentGeneration(latestSubscription, contentGeneration);
    if (!latestSubscription.updateTime?.isEqual(subscriptionSnap.updateTime!)) {
      throw new HttpError(409, 'The subscription changed during refresh. Try again.', 'subscription_changed');
    }
    transaction.set(subscriptionRef, {
      ...subscription,
      lastVideosImported: videosImported,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });
  return {
    subscription: { id: subscriptionId, ...subscription },
    videosImported,
    refreshedAt,
    contentGeneration,
  };
};

router.post('/api/families/:familyId/subscriptions/:subscriptionId/refresh', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const subscriptionId = String(request.params.subscriptionId);
  const authToken = await requireFamilyParent(request, familyId);
  const parsed = z.object({
    contentGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }).strict().safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'The current content generation is required.', 'invalid_request');
  await consumeFixedWindowQuotas([
    { scope: `subscription-refresh:user:${familyId}:${authToken.uid}`, limit: 20, windowMs: 10 * 60 * 1000 },
    { scope: `subscription-refresh:family:${familyId}`, limit: 100, windowMs: 60 * 60 * 1000 },
  ]);
  response.json(await refreshFamilySubscription(familyId, subscriptionId, {
    uid: authToken.uid,
    name: authToken.name,
    email: authToken.email,
    picture: authToken.picture,
  }, parsed.data.contentGeneration));
}));

export default router;
