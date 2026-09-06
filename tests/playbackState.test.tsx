// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HistoryView from '../components/HistoryView';
import HomeView from '../components/HomeView';
import VideoPlayerView, { canReuseMediaUrl, isMediaUrlFresh } from '../components/VideoPlayerView';
import WishlistView from '../components/WishlistView';
import { getCachedVideoUrl, removeCachedVideo } from '../services/mediaCacheService';
import { refreshCleanMediaUrl } from '../services/mediaApi';
import { getVideoChatResponse } from '../services/geminiService';
import {
  Family,
  ParentalControls,
  ReactionType,
  User,
  Video,
  Wish,
  getVideoPlaybackState,
} from '../types';

vi.mock('../services/mediaCacheService', () => ({
  getCachedVideoUrl: vi.fn().mockResolvedValue(null),
  cacheVideo: vi.fn().mockResolvedValue('cached'),
  removeCachedVideo: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/geminiService', () => ({
  AI_UNSURE_RESPONSE: 'unsure',
  getVideoChatResponse: vi.fn().mockResolvedValue('answer'),
}));

vi.mock('../services/mediaApi', () => ({
  getMediaReferenceFromUrl: vi.fn().mockReturnValue(undefined),
  refreshCleanMediaUrl: vi.fn(),
}));

describe('short-lived media URLs', () => {
  it('refreshes missing, malformed, and nearly expired URLs', () => {
    const now = Date.parse('2026-08-31T12:00:00Z');
    expect(isMediaUrlFresh(undefined, undefined, now)).toBe(false);
    expect(isMediaUrlFresh('https://storage.test/video', 'not-a-date', now)).toBe(false);
    expect(
      isMediaUrlFresh('https://storage.test/video', '2026-08-31T12:04:00Z', now)
    ).toBe(false);
    expect(
      isMediaUrlFresh('https://storage.test/video', '2026-08-31T13:00:00Z', now)
    ).toBe(true);
    expect(
      canReuseMediaUrl(
        'https://firebasestorage.googleapis.com/legacy-token',
        undefined,
        'family_123/video.mp4',
        now
      )
    ).toBe(false);
    expect(canReuseMediaUrl('/media/local-only.mp4', undefined, undefined, now)).toBe(true);
  });
});

const parent: User = {
  id: 'parent-1',
  name: 'Parent',
  avatarUrl: 'parent.png',
  role: 'parent',
  status: 'active',
};

const childA: User = {
  id: 'child-a',
  name: 'Avery',
  avatarUrl: 'a.png',
  role: 'child',
  status: 'active',
};

const childB: User = {
  id: 'child-b',
  name: 'Blake',
  avatarUrl: 'b.png',
  role: 'child',
  status: 'active',
};

const controls = (strictPrivacy = false): ParentalControls => ({
  dailyTimeLimit: 60,
  schedule: { start: '08:00', end: '20:00' },
  isEnabled: true,
  strictPrivacy,
});

const makeVideo = (overrides: Partial<Video> = {}): Video => ({
  id: 'share-1',
  sourceVideoId: 'dQw4w9WgXcQ',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'Shared science lesson',
  summary: 'A family lesson',
  sender: parent,
  recipients: [childA, childB],
  status: 'unseen',
  watchDuration: 0,
  totalDuration: 1000,
  platform: 'youtube',
  reactions: { [ReactionType.LOVE]: 0, [ReactionType.DISLIKE]: 0 },
  comments: [],
  childPlayback: {
    [childA.id]: {
      status: 'seen',
      watchDuration: 900,
      positionSeconds: 950,
      totalDuration: 1000,
    },
    [childB.id]: {
      status: 'unseen',
      watchDuration: 0,
      positionSeconds: 0,
      totalDuration: 1000,
    },
  },
  ...overrides,
});

const playerProps = (video: Video, overrides: Record<string, unknown> = {}) => ({
  video,
  onClose: vi.fn(),
  onUpdateVideo: vi.fn(),
  onTimeUpdate: vi.fn(),
  onAiHelpRequest: vi.fn(),
  currentUser: childA,
  onDeleteVideo: vi.fn(),
  parentalControls: controls(),
  ...overrides,
});

describe('per-child playback and visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(refreshCleanMediaUrl).mockReset();
    vi.mocked(getCachedVideoUrl).mockResolvedValue(null);
    vi.mocked(getVideoChatResponse).mockResolvedValue('answer');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it('resolves the same shared video independently for each child', () => {
    const video = makeVideo();
    expect(getVideoPlaybackState(video, childA).status).toBe('seen');
    expect(getVideoPlaybackState(video, childB).status).toBe('unseen');

    const { unmount } = render(
      <HistoryView videos={[video]} currentUser={childA} onSelectVideo={vi.fn()} onDeleteVideo={vi.fn()} />,
    );
    expect(screen.getByText(video.title)).toBeDefined();
    unmount();

    render(
      <HistoryView videos={[video]} currentUser={childB} onSelectVideo={vi.fn()} onDeleteVideo={vi.fn()} />,
    );
    expect(screen.queryByText(video.title)).toBeNull();
  });

  it('shows the new badge using the signed-in child state', () => {
    render(
      <HomeView videos={[makeVideo()]} currentUser={childB} onSelectVideo={vi.fn()} onDeleteVideo={vi.fn()} />,
    );
    expect(screen.getByText('NEW')).toBeDefined();
    expect(screen.getByText('1 new')).toBeDefined();
  });

  it('only shows a child wishes authored by that child', () => {
    const wishes: Wish[] = [
      { id: 'wish-a', text: 'Planets', status: 'pending', author: childA, authorId: childA.id, timestamp: 'today' },
      { id: 'wish-b', text: 'Dinosaurs', status: 'pending', author: childB, authorId: childB.id, timestamp: 'today' },
    ];
    render(
      <WishlistView
        wishes={wishes}
        currentUser={childA}
        onAddWish={vi.fn()}
        onFulfillWish={vi.fn()}
        onRejectWish={vi.fn()}
        onFindRecommendations={vi.fn()}
        onAddRecommendedVideo={vi.fn()}
      />,
    );
    expect(screen.getByText('"Planets"')).toBeDefined();
    expect(screen.queryByText('"Dinosaurs"')).toBeNull();
  });

  it('blocks external embeds in Strict Privacy mode', () => {
    render(
      <VideoPlayerView {...playerProps(makeVideo({ childPlayback: undefined }), {
        parentalControls: controls(true),
      })} />,
    );
    expect(screen.getByText('Clean stream not available yet')).toBeDefined();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('requires a clean stream for social providers instead of rendering an inert embed', () => {
    render(
      <VideoPlayerView {...playerProps(makeVideo({
        platform: 'instagram',
        url: 'https://www.instagram.com/reel/example/',
        embedUrl: 'https://www.instagram.com/p/example/embed/',
        childPlayback: undefined,
      }), {
        parentalControls: { ...controls(false), isEnabled: false },
      })} />,
    );
    expect(screen.getByText('Clean stream required for screen-time controls')).toBeDefined();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('flushes progress every 15 seconds without full-video writes', () => {
    vi.useFakeTimers();
    const onPlaybackProgress = vi.fn();
    const onUpdateVideo = vi.fn();
    const video = makeVideo({
      localVideoUrl: '/media/lesson.mp4',
      playbackMode: 'local',
      childPlayback: undefined,
    });
    const { getByLabelText } = render(
      <VideoPlayerView {...playerProps(video, { onPlaybackProgress, onUpdateVideo })} />,
    );

    fireEvent.playing(getByLabelText('Clean Video Player'));
    act(() => vi.advanceTimersByTime(14_000));
    expect(onPlaybackProgress).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1_000));
    expect(onPlaybackProgress).toHaveBeenCalledTimes(1);
    expect(onPlaybackProgress.mock.calls[0][0]).toMatchObject({
      videoId: video.id,
      childId: childA.id,
      watchedSecondsDelta: 15,
      status: 'in_progress',
    });
    expect(onUpdateVideo).not.toHaveBeenCalled();
  });

  it('allows playback in parent preview without consuming time or writing progress', () => {
    vi.useFakeTimers();
    const onPlaybackProgress = vi.fn();
    const onVideoSeen = vi.fn();
    const onTimeUpdate = vi.fn();
    const onUpdateVideo = vi.fn();
    const video = makeVideo({
      localVideoUrl: '/media/preview.mp4',
      playbackMode: 'local',
      totalDuration: 10,
      childPlayback: undefined,
    });
    const { getByLabelText } = render(
      <VideoPlayerView {...playerProps(video, {
        isPreviewMode: true,
        onPlaybackProgress,
        onVideoSeen,
        onTimeUpdate,
        onUpdateVideo,
      })} />,
    );

    const player = getByLabelText('Clean Video Player');
    fireEvent.playing(player);
    act(() => vi.advanceTimersByTime(30_000));

    expect(player).toBeDefined();
    expect(onPlaybackProgress).not.toHaveBeenCalled();
    expect(onVideoSeen).not.toHaveBeenCalled();
    expect(onTimeUpdate).not.toHaveBeenCalled();
    expect(onUpdateVideo).not.toHaveBeenCalled();
  });

  it('emits one distinct seen transition and flushes on unmount', () => {
    vi.useFakeTimers();
    const onPlaybackProgress = vi.fn();
    const onVideoSeen = vi.fn();
    const video = makeVideo({
      localVideoUrl: '/media/short.mp4',
      playbackMode: 'local',
      totalDuration: 10,
      childPlayback: undefined,
    });
    const { getByLabelText, unmount } = render(
      <VideoPlayerView {...playerProps(video, { onPlaybackProgress, onVideoSeen })} />,
    );

    fireEvent.playing(getByLabelText('Clean Video Player'));
    act(() => vi.advanceTimersByTime(9_000));
    expect(onVideoSeen).toHaveBeenCalledTimes(1);
    expect(onVideoSeen.mock.calls[0][0]).toMatchObject({ status: 'seen', watchedSecondsDelta: 9 });

    act(() => vi.advanceTimersByTime(3_000));
    expect(onVideoSeen).toHaveBeenCalledTimes(1);
    unmount();
    expect(onPlaybackProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'seen',
      watchedSecondsDelta: 3,
    }));
  });

  it('queues trailing seconds on unmount while an earlier progress write is still pending', () => {
    vi.useFakeTimers();
    const onPlaybackProgress = vi.fn(() => new Promise<void>(() => undefined));
    const video = makeVideo({
      localVideoUrl: '/media/pending-sync.mp4',
      playbackMode: 'local',
      childPlayback: undefined,
    });
    const { getByLabelText, unmount } = render(
      <VideoPlayerView {...playerProps(video, { onPlaybackProgress })} />,
    );

    fireEvent.playing(getByLabelText('Clean Video Player'));
    act(() => vi.advanceTimersByTime(15_000));
    expect(onPlaybackProgress).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(4_000));
    unmount();
    expect(onPlaybackProgress).toHaveBeenCalledTimes(2);
    expect(onPlaybackProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      watchedSecondsDelta: 4,
    }));
  });

  it('offers a play button before Safari grants audible playback and handles rejection', async () => {
    const video = makeVideo({ localVideoUrl: '/media/lesson.mp4', playbackMode: 'local' });
    render(<VideoPlayerView {...playerProps(video)} />);
    const player = screen.getByLabelText('Clean Video Player') as HTMLVideoElement;
    player.play = vi.fn().mockRejectedValue(new DOMException('User gesture required', 'NotAllowedError'));
    expect(player.playsInline).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play video' })); });
    expect(screen.getByRole('button', { name: 'Play video' })).toBeDefined();
    expect(screen.getByRole('alert').textContent).toContain('Tap Play');
  });

  it('uses Safari native fullscreen when the standard container API is unavailable', async () => {
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4' }))} />);
    const player = screen.getByLabelText('Clean Video Player');
    const enterFullscreen = vi.fn();
    Object.defineProperty(player, 'webkitEnterFullscreen', { value: enterFullscreen });
    await act(async () => { fireEvent.click(screen.getByTitle('Fullscreen')); });
    expect(enterFullscreen).toHaveBeenCalledOnce();
  });

  it('does not charge screen time before playback starts or while video is buffering', () => {
    vi.useFakeTimers();
    const onTimeUpdate = vi.fn();
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4', childPlayback: undefined }), { onTimeUpdate })} />);
    const player = screen.getByLabelText('Clean Video Player');
    fireEvent.play(player);
    act(() => vi.advanceTimersByTime(5_000));
    expect(onTimeUpdate).not.toHaveBeenCalled();
    fireEvent.playing(player);
    act(() => vi.advanceTimersByTime(3_000));
    expect(onTimeUpdate).toHaveBeenCalledTimes(3);
    fireEvent.waiting(player);
    act(() => vi.advanceTimersByTime(10_000));
    expect(onTimeUpdate).toHaveBeenCalledTimes(3);
    fireEvent.playing(player);
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTimeUpdate).toHaveBeenCalledTimes(5);
  });

  it('never initializes YouTube while a legacy clean stream is being authorized in strict privacy', async () => {
    const youtubePlayer = vi.fn();
    window.YT = { Player: youtubePlayer };
    vi.mocked(refreshCleanMediaUrl).mockImplementation(() => new Promise(() => {}));
    render(<VideoPlayerView {...playerProps(makeVideo({ mediaReference: 'family/lesson.mp4', playbackMode: undefined }), { parentalControls: controls(true) })} />);
    await act(async () => {});
    expect(screen.getByText('Authorizing clean family playback…')).toBeDefined();
    expect(youtubePlayer).not.toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
    delete window.YT;
  });

  it.each([childA, parent])('authorizes a fresh stream for $role instead of using the saved parent capability', async currentUser => {
    const savedUrl = 'https://haevn-api.srv1306301.hstgr.cloud/media/family/lesson.mp4?token=parent-preview';
    const authorizedUrl = `https://haevn-api.srv1306301.hstgr.cloud/media/family/lesson.mp4?token=${currentUser.id}`;
    vi.mocked(refreshCleanMediaUrl).mockResolvedValue({
      success: true, mediaReference: 'family/lesson.mp4', videoUrl: authorizedUrl,
      videoUrlExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), storage: 'local', fileSize: 100,
    });
    render(<VideoPlayerView {...playerProps(makeVideo({
      localVideoUrl: savedUrl, mediaReference: 'family/lesson.mp4',
      mediaUrlExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), contentGeneration: 3,
    }), { currentUser })} />);
    expect(document.querySelector('video')?.getAttribute('src')).not.toBe(savedUrl);
    await act(async () => {});
    expect(refreshCleanMediaUrl).toHaveBeenCalledWith('family/lesson.mp4', 'share-1', 3);
    expect(screen.getByLabelText('Clean Video Player').getAttribute('src')).toBe(authorizedUrl);
  });

  it('never falls back to a fresh saved parent URL when the viewer is denied access', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(refreshCleanMediaUrl).mockRejectedValue(new Error('Not a recipient'));
    render(<VideoPlayerView {...playerProps(makeVideo({
      localVideoUrl: 'https://haevn-api.srv1306301.hstgr.cloud/media/family/lesson.mp4?token=parent-preview',
      mediaReference: 'family/lesson.mp4', mediaUrlExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }))} />);
    await act(async () => {});
    expect(refreshCleanMediaUrl).toHaveBeenCalledOnce();
    expect(screen.getByText('The clean family stream could not be authorized on this device.')).toBeDefined();
    expect(document.querySelector('video')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('evicts a broken cached blob and switches to the available clean stream', async () => {
    vi.mocked(getCachedVideoUrl).mockResolvedValue('blob:broken-cache');
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4' }))} />);
    await act(async () => {});
    expect(screen.getByLabelText('Clean Video Player').getAttribute('src')).toBe('blob:broken-cache');
    await act(async () => { fireEvent.error(screen.getByLabelText('Clean Video Player')); });
    expect(removeCachedVideo).toHaveBeenCalledWith(childA.id, 'share-1');
    expect(screen.getByLabelText('Clean Video Player').getAttribute('src')).toBe('/media/lesson.mp4');
  });

  it('keeps child Family Notes unavailable and bounds chat history to the backend limit', async () => {
    const chatHistory = Array.from({ length: 40 }, (_, index) => ({ id: `old-${index}`, author: index % 2 ? 'ai' as const : 'user' as const, text: `Message ${index}` }));
    const onUpdateVideo = vi.fn();
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4', childPlayback: { [childA.id]: { status: 'unseen', watchDuration: 0, positionSeconds: 0, chatHistory } } }), { onUpdateVideo })} />);
    expect(screen.queryByRole('button', { name: 'Family Notes' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Ask Sparky about this video...'), { target: { value: 'Another question' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send message' })); });
    const lastVideo = onUpdateVideo.mock.calls.at(-1)?.[0] as Video;
    expect(lastVideo.childPlayback?.[childA.id].chatHistory).toHaveLength(40);
    expect(lastVideo.childPlayback?.[childA.id].chatHistory?.[0].id).toBe('old-2');
  });

  it('does not send duplicate AI requests from rapid speech-recognition results', async () => {
    let recognition: { onresult: (event: unknown) => void; abort: () => void };
    window.SpeechRecognition = class {
      onresult = () => {};
      abort = () => {};
      constructor() { recognition = this; }
    };
    vi.mocked(getVideoChatResponse).mockImplementation(() => new Promise(() => {}));
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4' }))} />);
    await act(async () => {
      recognition.onresult({ results: [[{ transcript: 'How does this work?' }]] });
      recognition.onresult({ results: [[{ transcript: 'Another question' }]] });
    });
    expect(getVideoChatResponse).toHaveBeenCalledOnce();
    delete window.SpeechRecognition;
  });

  it('shows incoming parent notes while preserving an in-flight local note', async () => {
    let finish!: () => void;
    const onUpdateVideo = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const video = makeVideo({ localVideoUrl: '/media/lesson.mp4' });
    const props = playerProps(video, { currentUser: parent, onUpdateVideo });
    const { rerender } = render(<VideoPlayerView {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Family Notes' }));
    fireEvent.change(screen.getByPlaceholderText('Add a private note...'), { target: { value: 'My pending note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    rerender(<VideoPlayerView {...props} video={{ ...video, comments: [{ id: 'remote', text: 'Another parent note', author: parent, timestamp: 'today' }] }} />);
    expect(screen.getByText('My pending note')).toBeDefined();
    expect(screen.getByText('Another parent note')).toBeDefined();
    await act(async () => { finish(); });
  });

  it('restores an unsaved note to its input instead of leaving it displayed as saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<VideoPlayerView {...playerProps(makeVideo({ localVideoUrl: '/media/lesson.mp4' }), {
      currentUser: parent,
      onUpdateVideo: vi.fn().mockRejectedValue(new Error('offline')),
    })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Family Notes' }));
    fireEvent.change(screen.getByPlaceholderText('Add a private note...'), { target: { value: 'Please save this note' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send message' })); });
    expect(screen.queryByText('Please save this note')).toBeNull();
    expect((screen.getByPlaceholderText('Add a private note...') as HTMLInputElement).value).toBe('Please save this note');
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
  });
});
