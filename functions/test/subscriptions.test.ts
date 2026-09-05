import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../src/http';
import {
  buildImportedVideoRecord,
  feedVideoDocumentId,
  fetchYouTubeAtomFeed,
  parseYouTubeAtomFeed,
  selectActiveChildRecipients,
  selectNewFeedEntries,
  validateProviderUrl,
  validateYouTubeFeedUrl,
  type YouTubeFeedEntry,
} from '../src/routes/subscriptions';

const channelId = 'UCabcdefghijklmnopqrstuv';
const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
const atomFeed = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
    <entry>
      <id>yt:video:dQw4w9WgXcQ</id>
      <yt:videoId>dQw4w9WgXcQ</yt:videoId>
      <yt:channelId>${channelId}</yt:channelId>
      <title>Build &amp; Learn</title>
      <published>2026-08-30T12:00:00+00:00</published>
      <media:group>
        <media:title>Build &amp; Learn</media:title>
        <media:description><![CDATA[<p>A safe project &amp; explanation.</p>]]></media:description>
      </media:group>
    </entry>
    <entry>
      <yt:videoId>dQw4w9WgXcQ</yt:videoId>
      <yt:channelId>${channelId}</yt:channelId>
      <title>Duplicate item</title>
      <published>2026-08-30T12:00:00Z</published>
    </entry>
    <entry>
      <yt:videoId>abcdefghijk</yt:videoId>
      <yt:channelId>UCdifferentchannel12345</yt:channelId>
      <title>Wrong channel</title>
      <published>2026-08-30T12:00:00Z</published>
    </entry>
  </feed>`;

describe('YouTube subscription feeds', () => {
  it('rejects providers that do not have a working importer', () => {
    expect(() => validateProviderUrl('https://www.youtube.com/@science')).not.toThrow();
    expect(() => validateProviderUrl('https://www.tiktok.com/@science'))
      .toThrowError(expect.objectContaining({ code: 'unsupported_channel_provider' }));
  });

  it('accepts only the exact HTTPS YouTube Atom endpoint and expected channel', () => {
    expect(validateYouTubeFeedUrl(feedUrl, channelId).toString()).toBe(feedUrl);

    const rejected = [
      `http://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
      `https://www.youtube.com.evil.test/feeds/videos.xml?channel_id=${channelId}`,
      `https://www.youtube.com:444/feeds/videos.xml?channel_id=${channelId}`,
      `https://www.youtube.com/watch?channel_id=${channelId}`,
      `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}&redirect=https://evil.test`,
      'https://www.youtube.com/feeds/videos.xml?channel_id=UCwrongchannel1234567890',
    ];
    for (const value of rejected) {
      expect(() => validateYouTubeFeedUrl(value, channelId)).toThrow(HttpError);
    }
  });

  it('parses bounded normalized entries, decodes text, and removes duplicates or channel mismatches', () => {
    expect(parseYouTubeAtomFeed(atomFeed, channelId)).toEqual([{
      videoId: 'dQw4w9WgXcQ',
      title: 'Build & Learn',
      description: 'A safe project & explanation.',
      publishedAt: new Date('2026-08-30T12:00:00.000Z'),
    }]);
  });

  it('fetches XML with manual redirects and enforces response size and redirect host caps', async () => {
    const successFetch = vi.fn(async () => new Response(atomFeed, {
      status: 200,
      headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
    })) as unknown as typeof globalThis.fetch;
    await expect(fetchYouTubeAtomFeed(feedUrl, channelId, successFetch)).resolves.toHaveLength(1);
    expect(successFetch).toHaveBeenCalledWith(new URL(feedUrl), expect.objectContaining({ redirect: 'manual' }));

    const oversizedFetch = vi.fn(async () => new Response('<feed/>', {
      status: 200,
      headers: { 'content-type': 'application/xml', 'content-length': '600000' },
    })) as unknown as typeof globalThis.fetch;
    await expect(fetchYouTubeAtomFeed(feedUrl, channelId, oversizedFetch))
      .rejects.toMatchObject({ status: 413, code: 'feed_too_large' });

    const redirectFetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.test/feed.xml' },
    })) as unknown as typeof globalThis.fetch;
    await expect(fetchYouTubeAtomFeed(feedUrl, channelId, redirectFetch))
      .rejects.toMatchObject({ status: 422, code: 'invalid_feed_url' });
  });

  it('builds deterministic normalized videos for only the supplied active recipients', () => {
    const entry: YouTubeFeedEntry = {
      videoId: 'dQw4w9WgXcQ',
      title: 'Build & Learn',
      description: 'A safe project.',
      publishedAt: new Date('2026-08-30T12:00:00.000Z'),
    };
    const sender = { id: 'parent_1', name: 'Parent', avatarUrl: '', role: 'parent' as const, status: 'active' as const };
    const recipients = [{ id: 'child_1', name: 'Kid', avatarUrl: '', role: 'child' as const, status: 'active' as const }];
    const first = buildImportedVideoRecord('subscription_1', entry, sender, recipients, 4);
    const second = buildImportedVideoRecord('subscription_1', entry, sender, recipients, 4);

    expect(first).toMatchObject({
      contentGeneration: 4,
      id: feedVideoDocumentId('subscription_1', entry.videoId),
      sourceVideoId: entry.videoId,
      subscriptionId: 'subscription_1',
      platform: 'youtube',
      recipientIds: ['child_1'],
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    });
    expect(second.id).toBe(first.id);
  });

  it('deduplicates against source ids and deterministic documents before writes', () => {
    const entries: YouTubeFeedEntry[] = [
      {
        videoId: 'dQw4w9WgXcQ', title: 'Existing source', description: '',
        publishedAt: new Date('2026-08-30T12:00:00Z'),
      },
      {
        videoId: 'abcdefghijk', title: 'Existing document', description: '',
        publishedAt: new Date('2026-08-30T13:00:00Z'),
      },
      {
        videoId: 'lmnopqrstuv', title: 'New video', description: '',
        publishedAt: new Date('2026-08-30T14:00:00Z'),
      },
    ];

    expect(selectNewFeedEntries(
      'subscription_1',
      entries,
      ['dQw4w9WgXcQ'],
      [feedVideoDocumentId('subscription_1', 'abcdefghijk')]
    ).map(entry => entry.videoId)).toEqual(['lmnopqrstuv']);
  });

  it('targets only configured active and unsuspended child recipients', () => {
    const members = [
      { id: 'parent_1', data: { role: 'parent', status: 'active', name: 'Parent' } },
      { id: 'child_active', data: { role: 'child', status: 'active', suspended: false, name: 'Active' } },
      { id: 'child_suspended', data: { role: 'child', status: 'active', suspended: true, name: 'Suspended' } },
      { id: 'child_pending', data: { role: 'child', status: 'pending', name: 'Pending' } },
      { id: 'child_not_selected', data: { role: 'child', status: 'active', name: 'Other' } },
    ];

    expect(selectActiveChildRecipients(members, ['child_active', 'child_suspended'])
      .map(member => member.id)).toEqual(['child_active']);
    expect(selectActiveChildRecipients(members).map(member => member.id))
      .toEqual(['child_active', 'child_not_selected']);
  });
});
