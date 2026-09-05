/**
 * Video URL Parser Utility
 * Handles extracting video IDs, sanitizing raw share text, and fetching metadata
 * from YouTube, Instagram, TikTok, Twitter/X, and Facebook.
 */

import { extractMediaMetadata } from '../services/mediaApi';

export type VideoPlatform = 'youtube' | 'instagram' | 'tiktok' | 'twitter' | 'facebook' | 'unknown';

export interface ParsedVideoUrl {
    platform: VideoPlatform;
    videoId: string;
    originalUrl: string;
    embedUrl: string | null;
    thumbnailUrl: string | null;
}

export interface VideoMetadata {
    title?: string;
    thumbnailUrl?: string;
    authorName?: string;
    duration?: number;
    description?: string;
    realVideoId?: string;
}

const providerHosts = {
    youtube: new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']),
    instagram: new Set(['instagram.com', 'www.instagram.com']),
    tiktok: new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'v.tiktok.com']),
    twitter: new Set(['twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'x.com', 'www.x.com']),
    facebook: new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.watch']),
};

/**
 * Extract clean URL from raw text (e.g. Android Share Sheet message containing captions + link)
 */
export function extractCleanUrl(rawText: string): string {
    if (!rawText) return '';
    const trimmed = rawText.trim();

    // Match HTTP/HTTPS URL
    const urlMatch = trimmed.match(/(https?:\/\/[^\s]+)/i);
    if (urlMatch && urlMatch[1]) {
        let url = urlMatch[1];
        // Strip trailing punctuation like parenthesis, commas, dots
        url = url.replace(/[).,;!?]+$/, '');
        return url;
    }
    return trimmed;
}

/**
 * Parse a video URL and extract platform-specific information
 */
export function parseVideoUrl(urlInput: string): ParsedVideoUrl {
    const trimmedUrl = extractCleanUrl(urlInput);
    const unknownResult: ParsedVideoUrl = {
        platform: 'unknown',
        videoId: '',
        originalUrl: trimmedUrl,
        embedUrl: null,
        thumbnailUrl: null,
    };
    let inputUrl: URL;
    try {
        inputUrl = new URL(trimmedUrl);
    } catch {
        return unknownResult;
    }
    const hostname = inputUrl.hostname.toLowerCase().replace(/\.$/, '');
    if (
        inputUrl.protocol !== 'https:'
        || inputUrl.username
        || inputUrl.password
        || (inputUrl.port && inputUrl.port !== '443')
    ) {
        return unknownResult;
    }

    // YouTube
    const youtubeId = providerHosts.youtube.has(hostname) ? extractYouTubeId(trimmedUrl) : null;
    if (youtubeId) {
        return {
            platform: 'youtube',
            videoId: youtubeId,
            originalUrl: trimmedUrl,
            // Strict Privacy uses clean media; these parameters only configure
            // the optional provider player and are not a privacy boundary.
            embedUrl: `https://www.youtube-nocookie.com/embed/${youtubeId}?rel=0&autoplay=1&playsinline=1&controls=0&iv_load_policy=3&disablekb=1`,
            thumbnailUrl: `https://img.youtube.com/vi/${youtubeId}/hqdefault.jpg`,
        };
    }

    // Instagram
    const instagramId = providerHosts.instagram.has(hostname) ? extractInstagramId(trimmedUrl) : null;
    if (instagramId) {
        return {
            platform: 'instagram',
            videoId: instagramId,
            originalUrl: trimmedUrl,
            embedUrl: `https://www.instagram.com/p/${instagramId}/embed/?hidecaption=1`,
            thumbnailUrl: null,
        };
    }

    // TikTok
    const tiktokData = providerHosts.tiktok.has(hostname) ? extractTikTokId(trimmedUrl) : null;
    if (tiktokData) {
        return {
            platform: 'tiktok',
            videoId: tiktokData.videoId,
            originalUrl: trimmedUrl,
            embedUrl: `https://www.tiktok.com/embed/v2/${tiktokData.videoId}`,
            thumbnailUrl: null,
        };
    }

    // Twitter/X
    const twitterId = providerHosts.twitter.has(hostname) ? extractTwitterId(trimmedUrl) : null;
    if (twitterId) {
        return {
            platform: 'twitter',
            videoId: twitterId,
            originalUrl: trimmedUrl,
            embedUrl: null,
            thumbnailUrl: null,
        };
    }

    // Facebook
    const facebookId = providerHosts.facebook.has(hostname) ? extractFacebookId(trimmedUrl) : null;
    if (facebookId) {
        return {
            platform: 'facebook',
            videoId: facebookId,
            originalUrl: trimmedUrl,
            embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(trimmedUrl)}&show_text=false`,
            thumbnailUrl: null,
        };
    }

    return unknownResult;
}

/**
 * Extract YouTube video ID from various URL formats (watch, youtu.be, shorts, embed)
 */
export function extractYouTubeId(url: string): string | null {
    if (/^[A-Za-z0-9_-]{11}$/.test(url)) return url;
    const parsed = parseProviderUrl(url, providerHosts.youtube);
    if (!parsed) return null;
    const candidate = parsed.hostname.replace(/\.$/, '') === 'youtu.be'
        ? parsed.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/)?.[1]
        : parsed.pathname === '/watch'
            ? parsed.searchParams.get('v')
            : parsed.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})\/?$/)?.[1];
    return candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
}

const parseProviderUrl = (value: string, hosts: Set<string>): URL | null => {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:'
            && !parsed.username && !parsed.password && (!parsed.port || parsed.port === '443')
            && hosts.has(parsed.hostname.toLowerCase().replace(/\.$/, ''))
            ? parsed : null;
    } catch {
        return null;
    }
};

/**
 * Extract Instagram post/reel ID from URL
 */
export function extractInstagramId(url: string): string | null {
    const parsed = parseProviderUrl(url, providerHosts.instagram);
    return parsed?.pathname.match(/^\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)\/?$/)?.[1] || null;
}

/**
 * Extract TikTok video ID from URL
 */
export function extractTikTokId(url: string): { videoId: string; username?: string } | null {
    const parsed = parseProviderUrl(url, providerHosts.tiktok);
    if (!parsed) return null;
    const fullMatch = parsed.pathname.match(/^\/@([^/]+)\/video\/(\d+)\/?$/);
    if (fullMatch && fullMatch[2]) {
        return { videoId: fullMatch[2], username: fullMatch[1] };
    }

    const shortId = ['vm.tiktok.com', 'v.tiktok.com'].includes(parsed.hostname.replace(/\.$/, ''))
        ? parsed.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/)?.[1]
        : parsed.pathname.match(/^\/t\/([A-Za-z0-9_-]+)\/?$/)?.[1];
    return shortId ? { videoId: shortId } : null;
}

/**
 * Extract Twitter/X video tweet ID from URL
 */
export function extractTwitterId(url: string): string | null {
    const parsed = parseProviderUrl(url, providerHosts.twitter);
    return parsed?.pathname.match(/^\/[^/]+\/status\/(\d+)(?:\/(?:video|photo)\/\d+)?\/?$/)?.[1] || null;
}

/**
 * Extract Facebook video ID from URL
 */
export function extractFacebookId(url: string): string | null {
    const parsed = parseProviderUrl(url, providerHosts.facebook);
    if (!parsed) return null;
    if (parsed.hostname.replace(/\.$/, '') === 'fb.watch') {
        return parsed.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/)?.[1] || null;
    }
    if (/^\/watch\/?$/.test(parsed.pathname)) {
        const candidate = parsed.searchParams.get('v');
        return candidate && /^\d+$/.test(candidate) ? candidate : null;
    }
    return parsed.pathname.match(/^\/(?:.*\/)?videos\/(\d+)\/?$/)?.[1]
        || parsed.pathname.match(/^\/reel\/(\d+)\/?$/)?.[1]
        || parsed.pathname.match(/^\/share\/(?:r|v)\/([A-Za-z0-9_-]+)\/?$/)?.[1]
        || null;
}

/**
 * Fetch video metadata through HAEVN's authenticated backend.
 */
export async function fetchVideoMetadata(
    urlInput: string,
    familyId?: string,
    contentGeneration = 0
): Promise<VideoMetadata> {
    const cleanUrl = extractCleanUrl(urlInput);
    const parsed = parseVideoUrl(cleanUrl);

    // Tier 1: Try the authenticated HAEVN media service. Production uses the
    // configured service URL (or same-origin); only Vite development falls back
    // to localhost.
    try {
        const data = await extractMediaMetadata(cleanUrl, familyId, contentGeneration);
        if (data.success) {
            return {
                title: data.title,
                thumbnailUrl: data.thumbnailUrl || (parsed.platform === 'youtube' ? parsed.thumbnailUrl || undefined : undefined),
                authorName: data.uploader,
                duration: data.duration,
                description: data.description,
                realVideoId: data.videoId,
            };
        }
    } catch {
        // Backend not available or timed out, proceed to Tier 2
    }

    // Static YouTube thumbnails are deterministic and require no metadata
    // broker. Other fields remain editable when the private service is offline.
    if (parsed.platform === 'youtube' && parsed.thumbnailUrl) {
        return { thumbnailUrl: parsed.thumbnailUrl };
    }

    return {};
}

/**
 * Check if a URL is a valid video URL from a supported platform
 */
export function isValidVideoUrl(url: string): boolean {
    const parsed = parseVideoUrl(url);
    return parsed.platform !== 'unknown' && parsed.videoId !== '';
}

/**
 * Get a human-readable platform name
 */
export function getPlatformDisplayName(platform: VideoPlatform): string {
    const names: Record<VideoPlatform, string> = {
        youtube: 'YouTube',
        instagram: 'Instagram',
        tiktok: 'TikTok',
        twitter: 'X (Twitter)',
        facebook: 'Facebook',
        unknown: 'Unknown',
    };
    return names[platform] || 'Video';
}
