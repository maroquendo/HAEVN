import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Video,
  Comment,
  ReactionType,
  User,
  ChatMessage,
  ParentalControls,
  ChildPlaybackState,
  PlaybackProgressUpdate,
  getVideoPlaybackState,
  getVideoSourceId,
  withVideoPlaybackState,
} from '../types';
import { LoveIcon, DislikeIcon, SendIcon, CloseIcon, RobotIcon, InfoIcon, TrashIcon } from './icons';
import { getVideoChatResponse, AI_UNSURE_RESPONSE } from '../services/geminiService';
import { getCachedVideoUrl, cacheVideo, removeCachedVideo } from '../services/mediaCacheService';
import { getMediaReferenceFromUrl, refreshCleanMediaUrl } from '../services/mediaApi';
import clsx from 'clsx';
import { motion } from 'framer-motion';

declare global {
  interface Window {
    onYouTubeIframeAPIReady?: () => void;
    YT: any;
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
  }
}

interface VideoPlayerViewProps {
  video: Video;
  onClose: () => void;
  onUpdateVideo: (updatedVideo: Video) => void | Promise<void>;
  /** Legacy session counter. New integrations should persist onPlaybackProgress. */
  onTimeUpdate?: (seconds: number) => void;
  onPlaybackProgress?: (update: PlaybackProgressUpdate) => void | Promise<void>;
  onVideoSeen?: (update: PlaybackProgressUpdate) => void | Promise<void>;
  onAiHelpRequest: (video: Video) => void;
  currentUser: User;
  onDeleteVideo: (videoId: string) => void;
  parentalControls: ParentalControls;
  /** Parent preview never consumes a child's time or changes playback history. */
  isPreviewMode?: boolean;
  /** Isolates offline media by the family/member authorization context. */
  cacheScope?: string;
  /** Family reset generation used when exchanging private media URLs. */
  contentGeneration?: number;
}

type PlayerMode = 'local' | 'youtube' | 'instagram' | 'tiktok' | 'twitter' | 'facebook' | 'error';

const PROGRESS_FLUSH_SECONDS = 15;
const SEEN_THRESHOLD = 0.9;
const MEDIA_URL_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const YOUTUBE_API_SCRIPT_ID = 'haevn-youtube-iframe-api';

let youtubeApiPromise: Promise<void> | null = null;

const loadYouTubeIframeApi = (): Promise<void> => {
  if (window.YT?.Player) return Promise.resolve();
  if (youtubeApiPromise) return youtubeApiPromise;

  youtubeApiPromise = new Promise<void>((resolve, reject) => {
    let settled = false;
    let timeoutId = 0;
    const previousReadyHandler = window.onYouTubeIframeAPIReady;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      if (error) reject(error);
      else resolve();
    };

    window.onYouTubeIframeAPIReady = () => {
      try {
        previousReadyHandler?.();
      } finally {
        finish();
      }
    };

    let script = document.getElementById(YOUTUBE_API_SCRIPT_ID) as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.id = YOUTUBE_API_SCRIPT_ID;
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      document.head.appendChild(script);
    }

    script.addEventListener('error', () => {
      script?.remove();
      finish(new Error('The YouTube player could not be loaded.'));
    }, { once: true });

    timeoutId = window.setTimeout(() => {
      script?.remove();
      finish(new Error('The YouTube player timed out while loading.'));
    }, 15_000);
  }).catch(error => {
    youtubeApiPromise = null;
    throw error;
  });

  return youtubeApiPromise;
};

export const isMediaUrlFresh = (url?: string, expiresAt?: string, now = Date.now()): boolean => {
  if (!url) return false;
  // This generic helper preserves local-only development URLs that intentionally
  // have no refresh contract. Reference-backed streams are authorized separately.
  if (!expiresAt) return true;
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(expiry) && expiry - now > MEDIA_URL_REFRESH_BUFFER_MS;
};

export const canReuseMediaUrl = (
  url?: string,
  expiresAt?: string,
  mediaReference?: string,
  now = Date.now()
): boolean => !mediaReference && isMediaUrlFresh(url, expiresAt, now);

const VideoPlayerView: React.FC<VideoPlayerViewProps> = ({
  video,
  onClose,
  onUpdateVideo,
  onTimeUpdate,
  onPlaybackProgress,
  onVideoSeen,
  onAiHelpRequest,
  currentUser,
  onDeleteVideo,
  parentalControls,
  isPreviewMode = false,
  cacheScope = currentUser.id,
  contentGeneration = video.contentGeneration || 0,
}) => {
  const [newComment, setNewComment] = useState('');
  const [localVideo, setLocalVideo] = useState<Video>(video);
  const [playback, setPlayback] = useState<ChildPlaybackState>(() => getVideoPlaybackState(video, currentUser));
  const [cachedStreamUrl, setCachedStreamUrl] = useState<string | null>(null);
  const mediaReference = video.mediaReference || getMediaReferenceFromUrl(video.localVideoUrl);
  const [resolvedStreamUrl, setResolvedStreamUrl] = useState<string | null>(() =>
    canReuseMediaUrl(video.localVideoUrl, video.mediaUrlExpiresAt, mediaReference)
      ? video.localVideoUrl || null
      : null
  );
  const [isResolvingMedia, setIsResolvingMedia] = useState(Boolean(mediaReference && !resolvedStreamUrl));
  const lastMediaRefreshAttemptAtRef = useRef(0);
  const sourceVideoId = getVideoSourceId(video);

  // Voice Interaction States for Sparky (100% Free Web Speech API)
  const [isVoiceEnabled, setIsVoiceEnabled] = useState(true);
  const [isListening, setIsListening] = useState(false);
  const [speechSupported, setSpeechSupported] = useState(false);
  const recognitionRef = useRef<any>(null);
  const aiRequestPendingRef = useRef(false);
  const submitQuestionRef = useRef<(question: string) => Promise<void>>(async () => {});

  const getInitialPlayerMode = (): PlayerMode => {
    if (video.localVideoUrl || mediaReference || cachedStreamUrl) {
      return 'local';
    }
    const platform = video.platform || 'youtube';
    if (platform === 'instagram') return 'instagram';
    if (platform === 'tiktok') return 'tiktok';
    if (platform === 'twitter') return 'twitter';
    if (platform === 'facebook') return 'facebook';
    return 'youtube';
  };

  const [playerMode, setPlayerMode] = useState<PlayerMode>(getInitialPlayerMode());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [interactionError, setInteractionError] = useState<string | null>(null);
  const failedProgressRef = useRef<PlaybackProgressUpdate | null>(null);
  const progressSyncingRef = useRef(false);
  const progressSyncCountRef = useRef(0);
  const mountedRef = useRef(true);
  const modeBeforeProgressErrorRef = useRef<PlayerMode>(getInitialPlayerMode());

  const commentsEndRef = useRef<null | HTMLDivElement>(null);
  const chatEndRef = useRef<null | HTMLDivElement>(null);
  const playerRef = useRef<any>(null);
  const nativeVideoRef = useRef<HTMLVideoElement | null>(null);
  const setNativeVideoElement = useCallback((element: HTMLVideoElement | null) => {
    if (!element) {
      // Stop native playback when the player is removed by a parental lock,
      // sign-out, or route change, including Safari native fullscreen.
      try { nativeVideoRef.current?.pause(); } catch { /* already stopped */ }
    }
    nativeVideoRef.current = element;
  }, []);
  const nativePlayerContainerRef = useRef<HTMLDivElement | null>(null);
  const cachedObjectUrlRef = useRef<string | null>(null);
  const watchIntervalRef = useRef<number | null>(null);
  const resumeWatchOnVisibleRef = useRef(false);
  const localVideoRef = useRef<Video>(video);
  const pendingCommentIdsRef = useRef(new Set<string>());
  const playbackRef = useRef<ChildPlaybackState>(getVideoPlaybackState(video, currentUser));
  const pendingWatchedSecondsRef = useRef(0);
  const callbacksRef = useRef({ onUpdateVideo, onTimeUpdate, onPlaybackProgress, onVideoSeen });
  callbacksRef.current = { onUpdateVideo, onTimeUpdate, onPlaybackProgress, onVideoSeen };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const persistVideoUpdate = async (updatedVideo: Video): Promise<boolean> => {
    try {
      await callbacksRef.current.onUpdateVideo(updatedVideo);
      if (mountedRef.current) setInteractionError(null);
      return true;
    } catch (error) {
      console.warn('Video interaction could not be saved.', error);
      if (mountedRef.current) setInteractionError('That change could not be saved. Check the connection and try again.');
      return false;
    }
  };

  useEffect(() => {
    // Adopt notes arriving from another parent while retaining only our own
    // unacknowledged additions. Chat and playback remain locally managed.
    const authoritative = video.comments || [];
    const existingIds = new Set(authoritative.map(comment => comment.id));
    const pending = localVideoRef.current.comments.filter(comment =>
      pendingCommentIdsRef.current.has(comment.id) && !existingIds.has(comment.id)
    );
    const updated = { ...localVideoRef.current, comments: [...authoritative, ...pending] };
    localVideoRef.current = updated;
    setLocalVideo(updated);
  }, [video.comments]);

  const [activeTab, setActiveTab] = useState<'chat' | 'comments'>('chat');
  const [chatInput, setChatInput] = useState('');
  const [isAiThinking, setIsAiThinking] = useState(false);
  // Safari may decline audible autoplay. Keep a visible play button until the
  // media element or provider confirms that playback actually started.
  const [isPlaying, setIsPlaying] = useState(false);
  const [isVideoEnded, setIsVideoEnded] = useState(false);
  const [currentTime, setCurrentTime] = useState(playback.positionSeconds);
  const [totalDuration, setTotalDuration] = useState(playback.totalDuration || video.totalDuration || 0);

  const isChild = currentUser.role === 'child';
  const isTrackingPlayback = isChild && !isPreviewMode;
  const isTrackingPlaybackRef = useRef(isTrackingPlayback);
  isTrackingPlaybackRef.current = isTrackingPlayback;
  const hasCleanMedia = Boolean(mediaReference || video.localVideoUrl || resolvedStreamUrl || cachedStreamUrl);
  const externalPlaybackBlocked = Boolean(parentalControls.strictPrivacy);
  const socialPlaybackNeedsCleanMedia = Boolean(
    ['instagram', 'tiktok', 'twitter', 'facebook'].includes(playerMode)
  );

  const applyPlayback = (nextPlayback: ChildPlaybackState) => {
    playbackRef.current = nextPlayback;
    setPlayback(nextPlayback);
    const nextVideo = withVideoPlaybackState(localVideoRef.current, currentUser, nextPlayback);
    localVideoRef.current = nextVideo;
    setLocalVideo(nextVideo);
  };

  const makeProgressUpdate = (): PlaybackProgressUpdate => ({
    eventId: globalThis.crypto?.randomUUID?.(),
    videoId: localVideoRef.current.id,
    childId: isChild ? currentUser.id : undefined,
    watchedSecondsDelta: pendingWatchedSecondsRef.current,
    positionSeconds: playbackRef.current.positionSeconds,
    totalDuration: playbackRef.current.totalDuration || localVideoRef.current.totalDuration || 0,
    status: playbackRef.current.status,
    occurredAt: new Date().toISOString(),
  });

  const pauseForProgressSyncFailure = (update: PlaybackProgressUpdate, error: unknown) => {
    console.warn('Playback progress could not be synchronized.', error);
    if (watchIntervalRef.current !== null) {
      window.clearInterval(watchIntervalRef.current);
      watchIntervalRef.current = null;
    }
    // Seconds accumulated after this request began must enter the durable API
    // queue before playback is paused, including during pagehide/unmount.
    if (pendingWatchedSecondsRef.current > 0 && !failedProgressRef.current) {
      flushProgress(true);
    }
    if (!failedProgressRef.current) failedProgressRef.current = update;
    try { nativeVideoRef.current?.pause(); } catch { /* already stopped */ }
    try { playerRef.current?.pauseVideo?.(); } catch { /* already stopped */ }
    if (!mountedRef.current) return;
    setIsPlaying(false);
    modeBeforeProgressErrorRef.current = playerMode === 'error' ? getInitialPlayerMode() : playerMode;
    setErrorMessage('Playback paused because screen time could not be synchronized. Reconnect and try again.');
    setPlayerMode('error');
  };

  const flushProgress = (force = false): PlaybackProgressUpdate | null => {
    if (
      !isTrackingPlaybackRef.current
      || failedProgressRef.current
      || (!force && pendingWatchedSecondsRef.current === 0)
    ) return null;
    const update = makeProgressUpdate();
    pendingWatchedSecondsRef.current = 0;

    if (callbacksRef.current.onPlaybackProgress) {
      try {
        const result = callbacksRef.current.onPlaybackProgress(update);
        if (result) {
          progressSyncCountRef.current += 1;
          progressSyncingRef.current = true;
          void Promise.resolve(result)
            .catch(error => pauseForProgressSyncFailure(update, error))
            .finally(() => {
              progressSyncCountRef.current = Math.max(0, progressSyncCountRef.current - 1);
              progressSyncingRef.current = progressSyncCountRef.current > 0;
            });
        }
      } catch (error) {
        pauseForProgressSyncFailure(update, error);
      }
    } else {
      // Backward-compatible fallback: persist the full video at most every 15s
      // and on pause/end/close, never once per second.
      persistVideoUpdate(localVideoRef.current);
    }
    return update;
  };

  const retryFailedProgress = () => {
    const update = failedProgressRef.current;
    const callback = callbacksRef.current.onPlaybackProgress;
    if (!update || !callback || progressSyncingRef.current) return;
    progressSyncCountRef.current += 1;
    progressSyncingRef.current = true;
    void Promise.resolve(callback(update))
      .then(() => {
        failedProgressRef.current = null;
        setErrorMessage(null);
        setPlayerMode(modeBeforeProgressErrorRef.current);
      })
      .catch(error => {
        console.warn('Playback progress retry failed.', error);
        setErrorMessage('Playback is still paused. Check the connection and try again.');
      })
      .finally(() => {
        progressSyncCountRef.current = Math.max(0, progressSyncCountRef.current - 1);
        progressSyncingRef.current = progressSyncCountRef.current > 0;
      });
  };

  const markSeenIfNeeded = (force = false) => {
    if (!isTrackingPlaybackRef.current || playbackRef.current.status === 'seen') return;
    const total = playbackRef.current.totalDuration || localVideoRef.current.totalDuration || 0;
    const progressRatio = total > 0 ? playbackRef.current.positionSeconds / total : 0;
    if (!force && progressRatio < SEEN_THRESHOLD) return;

    applyPlayback({
      ...playbackRef.current,
      status: 'seen',
      lastWatchedAt: new Date().toISOString(),
    });
    const update = flushProgress(true);
    if (update && callbacksRef.current.onVideoSeen) {
      void callbacksRef.current.onVideoSeen(update);
    }
  };

  const tickWatchTime = () => {
    if (!isTrackingPlaybackRef.current) return;
    const current = playbackRef.current;
    let positionSeconds = current.positionSeconds + 1;
    let duration = current.totalDuration || localVideoRef.current.totalDuration || 0;

    if (nativeVideoRef.current) {
      positionSeconds = nativeVideoRef.current.currentTime || positionSeconds;
      duration = Number.isFinite(nativeVideoRef.current.duration) ? nativeVideoRef.current.duration : duration;
    } else if (playerRef.current?.getCurrentTime) {
      try {
        positionSeconds = playerRef.current.getCurrentTime() || positionSeconds;
        duration = playerRef.current.getDuration?.() || duration;
      } catch {
        // Some embedded players do not expose timing; elapsed watch time is the fallback.
      }
    }

    const nextPlayback: ChildPlaybackState = {
      ...current,
      status: current.status === 'unseen' ? 'in_progress' : current.status,
      watchDuration: current.watchDuration + 1,
      positionSeconds: Math.max(0, positionSeconds),
      totalDuration: duration,
      lastWatchedAt: new Date().toISOString(),
    };
    applyPlayback(nextPlayback);
    setCurrentTime(nextPlayback.positionSeconds);
    if (duration > 0) setTotalDuration(duration);
    pendingWatchedSecondsRef.current += 1;
    callbacksRef.current.onTimeUpdate?.(1);
    markSeenIfNeeded();
    if (pendingWatchedSecondsRef.current >= PROGRESS_FLUSH_SECONDS) flushProgress();
  };

  const startWatchTimer = () => {
    if (!isTrackingPlaybackRef.current || document.visibilityState === 'hidden' || watchIntervalRef.current !== null) return;
    watchIntervalRef.current = window.setInterval(tickWatchTime, 1000);
  };

  const stopWatchTimer = (flush = true) => {
    if (watchIntervalRef.current !== null) {
      clearInterval(watchIntervalRef.current);
      watchIntervalRef.current = null;
    }
    if (flush) flushProgress();
  };

  const playNativeVideo = async (restart = false) => {
    const element = nativeVideoRef.current;
    if (!element) return;
    try {
      if (restart) element.currentTime = 0;
      await element.play();
      if (!mountedRef.current || nativeVideoRef.current !== element) return;
      setIsVideoEnded(false);
      setInteractionError(null);
    } catch (error) {
      if (!mountedRef.current || nativeVideoRef.current !== element) return;
      setIsPlaying(false);
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setInteractionError('Playback could not start. Tap Play to try again.');
      }
    }
  };

  const toggleFullscreen = async () => {
    const element = nativeVideoRef.current as (HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    }) | null;
    const container = nativePlayerContainerRef.current;
    if (!element || !container) return;
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (container.requestFullscreen) {
        // Preserve our play/pause controls in standard fullscreen browsers.
        await container.requestFullscreen();
      } else if (element.webkitEnterFullscreen) {
        // iPad/iPhone Safari can expose only the native video fullscreen API.
        element.webkitEnterFullscreen();
      } else {
        setInteractionError('Fullscreen is not available in this browser. You can still watch the video here.');
      }
    } catch {
      setInteractionError('Fullscreen could not open. Try again after the video starts playing.');
    }
  };

  const togglePlayPause = () => {
    if (playerMode === 'local' && nativeVideoRef.current) {
      if (nativeVideoRef.current.paused) {
        void playNativeVideo();
      } else {
        nativeVideoRef.current.pause();
        setIsPlaying(false);
      }
      return;
    }

    if (playerRef.current) {
      try {
        const state = playerRef.current.getPlayerState();
        if (state === 1) {
          playerRef.current.pauseVideo();
          setIsPlaying(false);
        } else {
          playerRef.current.playVideo();
          setIsVideoEnded(false);
        }
      } catch {
        setIsPlaying(false);
      }
    }
  };

  const handleSkip = (seconds: number) => {
    if (playerMode === 'local' && nativeVideoRef.current) {
      nativeVideoRef.current.currentTime = Math.max(0, Math.min(nativeVideoRef.current.duration || 0, nativeVideoRef.current.currentTime + seconds));
    } else if (playerRef.current && playerRef.current.getCurrentTime) {
      try {
        const current = playerRef.current.getCurrentTime();
        playerRef.current.seekTo(Math.max(0, current + seconds), true);
      } catch (e) {}
    }
  };

  useEffect(() => {
    if (!isTrackingPlayback) {
      stopWatchTimer(false);
      pendingWatchedSecondsRef.current = 0;
    }
  }, [isTrackingPlayback]);

  // YouTube Player Initialization
  useEffect(() => {
    if (playerMode !== 'youtube' || externalPlaybackBlocked) return;

    let isMounted = true;
    const onPlayerReady = (event: any) => {
      if (!isMounted) return;
      const iframe = event.target.getIframe?.();
      // Pointer shielding alone does not stop keyboard focus entering a
      // provider's links, comments, or recommendations.
      iframe?.setAttribute('tabindex', '-1');
      iframe?.setAttribute('aria-hidden', 'true');
      const resumeAt = playbackRef.current.positionSeconds;
      if (resumeAt > 0) {
        try { event.target.seekTo(resumeAt, true); } catch { /* start from zero */ }
      }
      event.target.playVideo();
    };

    const onPlayerStateChange = (event: any) => {
      if (!window.YT) return;
      if (event.data === window.YT.PlayerState.PLAYING) {
        setIsPlaying(true);
        setIsVideoEnded(false);
        startWatchTimer();
      } else if (event.data === window.YT.PlayerState.ENDED) {
        setIsPlaying(false);
        setIsVideoEnded(true);
        markSeenIfNeeded(true);
        stopWatchTimer();
        try {
          event.target.seekTo(0);
          event.target.pauseVideo();
        } catch (e) {}
      } else {
        setIsPlaying(false);
        stopWatchTimer();
      }
    };

    const onPlayerError = (event: any) => {
      console.warn("YouTube Player encountered an issue:", event.data);
      if (!isMounted) return;
      stopWatchTimer();
      setIsPlaying(false);
      setErrorMessage('This video cannot play in the browser. Ask a parent to prepare a clean family stream.');
      setPlayerMode('error');
    };

    const loadPlayer = () => {
      if (playerRef.current) return;
      if (!document.getElementById('youtube-player-container')) return;

      playerRef.current = new window.YT.Player('youtube-player-container', {
        videoId: sourceVideoId,
        host: 'https://www.youtube-nocookie.com',
        events: {
          'onReady': onPlayerReady,
          'onStateChange': onPlayerStateChange,
          'onError': onPlayerError,
          'onAutoplayBlocked': () => { if (isMounted) setIsPlaying(false); },
        },
        playerVars: {
          'autoplay': 1,
          'controls': 0,
          'playsinline': 1,
          'rel': 0,
          'modestbranding': 1,
          'disablekb': isChild ? 1 : 0,
          'fs': 0,
          'iv_load_policy': 3,
          'showinfo': 0,
          'cc_load_policy': 0,
          'origin': window.location.origin,
        }
      });
    };

    void loadYouTubeIframeApi()
      .then(() => {
        if (isMounted) loadPlayer();
      })
      .catch(error => {
        if (!isMounted) return;
        setErrorMessage(error instanceof Error ? error.message : 'The YouTube player could not be loaded.');
        setPlayerMode('error');
      });

    return () => {
      isMounted = false;
      stopWatchTimer();
      if (playerRef.current && playerRef.current.destroy) {
        playerRef.current.destroy();
        playerRef.current = null;
      }
    };
  }, [sourceVideoId, playerMode, isChild, externalPlaybackBlocked]);

  // Flush elapsed time when the app backgrounds or the modal unmounts. This
  // covers browser, installed PWA and Capacitor lifecycle behavior.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        // Background audio must not outlive screen-time accounting on tablets.
        try { nativeVideoRef.current?.pause(); } catch { /* already stopped */ }
        try { playerRef.current?.pauseVideo?.(); } catch { /* already stopped */ }
        resumeWatchOnVisibleRef.current = false;
        stopWatchTimer();
        return;
      }

      const nativeIsPlaying = nativeVideoRef.current && !nativeVideoRef.current.paused;
      let youtubeIsPlaying = false;
      try {
        youtubeIsPlaying = playerRef.current?.getPlayerState?.() === window.YT?.PlayerState?.PLAYING;
      } catch {
        youtubeIsPlaying = false;
      }
      const shouldResumeOpaqueEmbed = resumeWatchOnVisibleRef.current
        && !nativeVideoRef.current
        && !playerRef.current;
      resumeWatchOnVisibleRef.current = false;
      if (shouldResumeOpaqueEmbed || nativeIsPlaying || youtubeIsPlaying) {
        startWatchTimer();
      }
    };
    const handlePageHide = () => {
      try { nativeVideoRef.current?.pause(); } catch { /* already stopped */ }
      try { playerRef.current?.pauseVideo?.(); } catch { /* already stopped */ }
      stopWatchTimer();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      stopWatchTimer();
      try { recognitionRef.current?.abort?.(); } catch { /* already stopped */ }
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [playback.chatHistory, localVideo.chatHistory]);

  const commitVideoUpdate = (updatedVideo: Video) => {
    localVideoRef.current = updatedVideo;
    setLocalVideo(updatedVideo);
    return persistVideoUpdate(updatedVideo);
  };

  const setActiveChatHistory = (chatHistory: ChatMessage[]): Video => {
    if (isChild) {
      applyPlayback({ ...playbackRef.current, chatHistory });
      return localVideoRef.current;
    }
    const updatedVideo = { ...localVideoRef.current, chatHistory };
    localVideoRef.current = updatedVideo;
    setLocalVideo(updatedVideo);
    return updatedVideo;
  };

  const getActiveChatHistory = (): ChatMessage[] => isChild
    ? (playbackRef.current.chatHistory || [])
    : (localVideoRef.current.chatHistory || []);

  const handleReaction = (reaction: ReactionType) => {
    const updatedReactions = { ...localVideo.reactions };
    let updatedUserReaction: ReactionType | null = (isChild ? playbackRef.current.userReaction : localVideo.userReaction) || null;
    const currentReaction = isChild ? playbackRef.current.userReaction : localVideo.userReaction;

    if (currentReaction === reaction) {
      updatedReactions[reaction] = Math.max(0, updatedReactions[reaction] - 1);
      updatedUserReaction = null;
    } else {
      if (currentReaction) {
        updatedReactions[currentReaction] = Math.max(0, updatedReactions[currentReaction] - 1);
      }
      updatedReactions[reaction]++;
      updatedUserReaction = reaction;
    }

    let updatedVideo = { ...localVideoRef.current, reactions: updatedReactions };
    localVideoRef.current = updatedVideo;
    if (isChild) {
      applyPlayback({ ...playbackRef.current, userReaction: updatedUserReaction });
      updatedVideo = localVideoRef.current;
    } else {
      updatedVideo = { ...updatedVideo, userReaction: updatedUserReaction };
    }
    commitVideoUpdate(updatedVideo);
  };

  // Prefer this viewer's scoped offline blob. Reference-backed streams always
  // obtain a URL authorized for the current viewer, even if a saved parent URL
  // has not expired. Never use a stored capability as a fallback on denial.
  useEffect(() => {
    let isMounted = true;
    lastMediaRefreshAttemptAtRef.current = 0;
    setCachedStreamUrl(null);
    setResolvedStreamUrl(canReuseMediaUrl(video.localVideoUrl, video.mediaUrlExpiresAt, mediaReference)
      ? video.localVideoUrl || null
      : null);
    setIsResolvingMedia(Boolean(mediaReference));
    const initMediaCache = async () => {
      try {
        const cachedUrl = await getCachedVideoUrl(cacheScope, video.id);
        if (cachedUrl && !isMounted) {
          URL.revokeObjectURL(cachedUrl);
          return;
        }
        if (cachedUrl) {
          cachedObjectUrlRef.current = cachedUrl;
          setCachedStreamUrl(cachedUrl);
          setPlayerMode('local');
          setIsResolvingMedia(false);
          return;
        }

        let streamUrl = canReuseMediaUrl(
          video.localVideoUrl,
          video.mediaUrlExpiresAt,
          mediaReference
        )
          ? video.localVideoUrl
          : undefined;
        if (mediaReference && !streamUrl) {
          setIsResolvingMedia(true);
          lastMediaRefreshAttemptAtRef.current = Date.now();
          const refreshed = await refreshCleanMediaUrl(mediaReference, video.id, contentGeneration);
          streamUrl = refreshed.videoUrl;
        }

        if (streamUrl && isMounted) {
          setResolvedStreamUrl(streamUrl);
          setPlayerMode('local');
          setIsResolvingMedia(false);
          cacheVideo(cacheScope, video.id, streamUrl, video.title)
            .then(objectUrl => URL.revokeObjectURL(objectUrl))
            .catch(() => {});
        } else if (mediaReference && isMounted) {
          setPlayerMode('error');
          setErrorMessage('The clean family stream could not be authorized on this device.');
          setIsResolvingMedia(false);
        }
      } catch (e) {
        console.warn('Cache lookup failed:', e);
        if (isMounted && mediaReference) {
          setPlayerMode('error');
          setErrorMessage('The clean family stream could not be authorized on this device.');
          setIsResolvingMedia(false);
        }
      }
    };
    initMediaCache();
    return () => {
      isMounted = false;
      if (cachedObjectUrlRef.current) URL.revokeObjectURL(cachedObjectUrlRef.current);
      cachedObjectUrlRef.current = null;
    };
  }, [video.id, video.localVideoUrl, video.mediaUrlExpiresAt, video.title, mediaReference, cacheScope, contentGeneration, currentUser.id]);

  const handleCleanMediaError = async () => {
    stopWatchTimer();
    setIsPlaying(false);
    if (cachedStreamUrl) {
      // A truncated/corrupt offline blob must not keep overriding a fresh URL.
      setCachedStreamUrl(null);
      if (cachedObjectUrlRef.current) URL.revokeObjectURL(cachedObjectUrlRef.current);
      cachedObjectUrlRef.current = null;
      await removeCachedVideo(cacheScope, video.id);
      if (!mountedRef.current) return;
      if (resolvedStreamUrl) return;
    }
    const canRetry = Date.now() - lastMediaRefreshAttemptAtRef.current > 10_000;
    if (mediaReference && canRetry) {
      lastMediaRefreshAttemptAtRef.current = Date.now();
      setIsResolvingMedia(true);
      try {
        const refreshed = await refreshCleanMediaUrl(mediaReference, video.id, contentGeneration);
        if (!mountedRef.current) return;
        setResolvedStreamUrl(refreshed.videoUrl);
        setErrorMessage(null);
        setPlayerMode('local');
        setIsResolvingMedia(false);
        return;
      } catch (error) {
        console.warn('Clean media URL refresh failed:', error);
      }
    }
    setIsResolvingMedia(false);
    setPlayerMode('error');
    setErrorMessage('The clean family stream is unavailable on this device. Ask a parent to try sharing it again.');
  };

  // Speech recognition is optional; typing remains available on every browser.
  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRecognition) {
      try {
        const recognition = new SpeechRecognition();
        recognition.continuous = false;
        recognition.interimResults = false;
        recognition.lang = 'en-US';

        recognition.onstart = () => {
          setIsListening(true);
        };

        recognition.onresult = (event: any) => {
          const transcript = event.results[0][0]?.transcript;
          if (transcript) {
            setChatInput(transcript);
            void submitQuestionRef.current(transcript);
          }
        };

        recognition.onerror = (event: any) => {
          console.warn('Speech recognition error:', event.error);
          setIsListening(false);
        };

        recognition.onend = () => {
          setIsListening(false);
        };

        recognitionRef.current = recognition;
        setSpeechSupported(true);
      } catch (err) {
        console.warn('SpeechRecognition initialization error:', err);
      }
    }
  }, []);

  const toggleListening = () => {
    if (!recognitionRef.current) return;
    if (isListening) {
      recognitionRef.current.stop();
      setIsListening(false);
    } else {
      try {
        recognitionRef.current.start();
      } catch (e) {
        console.warn('Failed to start voice recognition:', e);
      }
    }
  };

  const speakSparkyResponse = (text: string) => {
    if (!isVoiceEnabled || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const cleanText = text.replace(/[\*\#\_]/g, '');
      const utterance = new SpeechSynthesisUtterance(cleanText);
      utterance.pitch = 1.15; // Friendly, warm kid tone
      utterance.rate = 0.95; // Gentle pace
      window.speechSynthesis.speak(utterance);
    } catch (e) {
      console.warn('Speech synthesis error:', e);
    }
  };

  const submitChatQuestion = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || !mountedRef.current || aiRequestPendingRef.current) return;
    aiRequestPendingRef.current = true;

    const userMessage: ChatMessage = { id: `user_${Date.now()}`, author: 'user', text: question.slice(0, 2_000) };
    const aiThinkingMessage: ChatMessage = { id: `ai_${Date.now()}`, author: 'ai', text: '', isLoading: true };

    // The API accepts forty messages. Retain the newest conversation so a
    // twenty-first question cannot make every later save fail validation.
    const currentChatHistory = getActiveChatHistory().filter(message => !message.isLoading).slice(-38);
    const updatedHistory = [...currentChatHistory, userMessage, aiThinkingMessage];

    const updatedVideo = setActiveChatHistory(updatedHistory);
    persistVideoUpdate(updatedVideo);
    setChatInput('');
    setIsAiThinking(true);

    try {
      const aiResponseText = await getVideoChatResponse(video.title, video.summary, currentChatHistory, userMessage.text);
      if (!mountedRef.current) return;
      if (aiResponseText.trim() === AI_UNSURE_RESPONSE && currentUser.role === 'child') {
        onAiHelpRequest(video);
      }

      const finalAiMessage: ChatMessage = { ...aiThinkingMessage, text: aiResponseText.slice(0, 2_000), isLoading: false };
      persistVideoUpdate(setActiveChatHistory([...currentChatHistory, userMessage, finalAiMessage]));
      speakSparkyResponse(aiResponseText);
    } catch {
      if (mountedRef.current) {
        persistVideoUpdate(setActiveChatHistory([...currentChatHistory, userMessage]));
        setInteractionError('Sparky could not answer. Please try your question again.');
      }
    } finally {
      aiRequestPendingRef.current = false;
      if (mountedRef.current) setIsAiThinking(false);
    }
  };
  submitQuestionRef.current = submitChatQuestion;

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newComment.trim() === '' || isChild) return;
    const text = newComment.trim().slice(0, 500);

    const comment: Comment = {
      id: globalThis.crypto?.randomUUID?.() || `${currentUser.id}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      author: currentUser,
      text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    const updatedVideo = { ...localVideoRef.current, comments: [...localVideoRef.current.comments, comment] };
    pendingCommentIdsRef.current.add(comment.id);
    setNewComment('');
    const saved = await commitVideoUpdate(updatedVideo);
    pendingCommentIdsRef.current.delete(comment.id);
    if (!saved && mountedRef.current) {
      const rolledBack = {
        ...localVideoRef.current,
        comments: localVideoRef.current.comments.filter(item => item.id !== comment.id),
      };
      localVideoRef.current = rolledBack;
      setLocalVideo(rolledBack);
      setNewComment(current => current || text);
    }
  };

  const handleSendChatMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitChatQuestion(chatInput);
  };

  const handleDeleteClick = () => {
    onDeleteVideo(video.id);
  };

  const renderPlayer = () => {
    // 1. Clean Native MP4 Stream Playback (Cached Blob or Server Range Stream)
    const activeStreamUrl = cachedStreamUrl || resolvedStreamUrl;
    if (playerMode === 'local' && isResolvingMedia && !activeStreamUrl) {
      return (
        <div className="flex h-full w-full items-center justify-center bg-black text-sm font-semibold text-white">
          Authorizing clean family playback…
        </div>
      );
    }
    if ((activeStreamUrl || playerMode === 'local') && playerMode !== 'error') {
      return (
        <div ref={nativePlayerContainerRef} className="relative w-full h-full bg-black flex items-center justify-center group overflow-hidden">
          <video
            ref={setNativeVideoElement}
            src={activeStreamUrl || undefined}
            autoPlay
            playsInline
            preload="metadata"
            disablePictureInPicture
            disableRemotePlayback
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              const resumeAt = playbackRef.current.positionSeconds;
              if (resumeAt > 0 && resumeAt < el.duration) el.currentTime = resumeAt;
              if (Number.isFinite(el.duration)) {
                setTotalDuration(el.duration);
              }
            }}
            onPlay={() => {
              setIsPlaying(true);
              setIsVideoEnded(false);
            }}
            onPlaying={() => {
              setIsPlaying(true);
              startWatchTimer();
            }}
            onWaiting={() => stopWatchTimer()}
            onSeeking={() => stopWatchTimer()}
            onPause={() => {
              setIsPlaying(false);
              stopWatchTimer();
            }}
            onEnded={() => {
              setIsPlaying(false);
              setIsVideoEnded(true);
              markSeenIfNeeded(true);
              stopWatchTimer();
            }}
            onError={() => { void handleCleanMediaError(); }}
            onTimeUpdate={(e) => {
              const el = e.currentTarget;
              setCurrentTime(el.currentTime);
              if (el.duration && !isNaN(el.duration)) {
                setTotalDuration(el.duration);
              }
            }}
            className="w-full h-full object-contain cursor-pointer"
            onClick={togglePlayPause}
            aria-label="Clean Video Player"
          />

          {/* Quick 10s Skip Buttons & Center Play/Pause */}
          {!isPlaying && !isVideoEnded && (
            <button
              type="button"
              aria-label="Play video"
              className="absolute inset-0 z-10 bg-black/30 flex items-center justify-center cursor-pointer"
              onClick={togglePlayPause}
            >
              <div className="p-5 rounded-full bg-black/60 text-white backdrop-blur-sm shadow-xl border border-white/20 transition transform hover:scale-110 flex items-center justify-center">
                <svg className="w-12 h-12 ml-1" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
              </div>
            </button>
          )}

          {/* Replay Screen */}
          {isVideoEnded && (
            <div className="absolute inset-0 bg-black/90 z-20 flex flex-col items-center justify-center p-6 text-center animate-fade-in backdrop-blur-md">
              <h3 className="text-2xl font-bold text-white mb-2">Hope you enjoyed the video! 🌟</h3>
              <p className="text-gray-400 text-sm mb-6 max-w-sm">Ask Sparky questions on the sidebar or watch it again.</p>
              <button
                onClick={() => { void playNativeVideo(true); }}
                className="flex items-center gap-2 px-6 py-3 bg-brand-500 hover:bg-brand-600 text-white font-bold rounded-2xl transition transform hover:scale-105 shadow-lg shadow-brand-500/20"
                title="Watch again"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                </svg>
                Watch Again
              </button>
            </div>
          )}

          {/* Custom Controls Bar */}
          <div className="absolute bottom-0 inset-x-0 p-3 bg-gradient-to-t from-black/80 to-transparent z-10 flex items-center justify-between text-white">
            <div className="flex items-center gap-3">
              <button onClick={togglePlayPause} className="p-1.5 hover:bg-white/20 rounded-lg transition" title={isPlaying ? "Pause" : "Play"}>
                {isPlaying ? (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
                ) : (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                )}
              </button>
              <button onClick={() => handleSkip(-10)} className="p-1.5 hover:bg-white/20 rounded-lg transition text-xs font-bold" title="Rewind 10s">
                -10s
              </button>
              <button onClick={() => handleSkip(10)} className="p-1.5 hover:bg-white/20 rounded-lg transition text-xs font-bold" title="Forward 10s">
                +10s
              </button>
              <span className="text-xs font-medium text-gray-300">
                {Math.floor(currentTime / 60)}:{(Math.floor(currentTime % 60)).toString().padStart(2, '0')} / {Math.floor(totalDuration / 60)}:{(Math.floor(totalDuration % 60)).toString().padStart(2, '0')}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button 
                onClick={() => { void toggleFullscreen(); }}
                className="p-1.5 hover:bg-white/20 rounded-lg transition"
                title="Fullscreen"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" /></svg>
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (externalPlaybackBlocked) {
      return (
        <div className="p-8 text-center flex flex-col items-center justify-center h-full bg-slate-950">
          <InfoIcon className="mx-auto h-12 w-12 text-indigo-300" />
          <h3 className="mt-3 text-xl font-semibold text-white">Clean stream not available yet</h3>
          <p className="mt-2 text-sm text-slate-300 max-w-md">
            Strict Privacy blocks YouTube and social-media embeds. A parent needs to prepare this video as a clean family stream before it can play here.
          </p>
        </div>
      );
    }

    if (socialPlaybackNeedsCleanMedia) {
      return (
        <div className="p-8 text-center flex flex-col items-center justify-center h-full bg-slate-950">
          <InfoIcon className="mx-auto h-12 w-12 text-indigo-300" />
          <h3 className="mt-3 text-xl font-semibold text-white">Clean stream required for screen-time controls</h3>
          <p className="mt-2 text-sm text-slate-300 max-w-md">
            This social embed cannot report real play and pause events. A parent must prepare a clean family stream so HAEVN can enforce the schedule and daily limit accurately.
          </p>
        </div>
      );
    }

    // 2. Fortified Sandboxed Embed Mode
    switch (playerMode) {
      case 'youtube':
        return (
          <div className="relative w-full h-full bg-black overflow-hidden flex items-center justify-center">
            <div id="youtube-player-container" className="w-full h-full pointer-events-none"></div>
            
            <div
              role="button"
              tabIndex={0}
              aria-label={isPlaying ? 'Pause video' : 'Play video'}
              onKeyDown={event => {
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  togglePlayPause();
                }
              }}
              className="absolute inset-0 z-10 bg-transparent flex items-center justify-center cursor-pointer group"
              onClick={togglePlayPause}
            >
              {!isPlaying && !isVideoEnded && (
                <div className="p-5 rounded-full bg-black/60 text-white backdrop-blur-sm transition-transform scale-100 group-hover:scale-110 shadow-lg border border-white/10 flex items-center justify-center">
                  <svg className="w-12 h-12 ml-1" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </div>
              )}

              {isVideoEnded && (
                <div className="absolute inset-0 bg-black/90 z-20 flex flex-col items-center justify-center p-6 text-center animate-fade-in backdrop-blur-md">
                  <h3 className="text-2xl font-bold text-white mb-2">Hope you enjoyed the video! 🌟</h3>
                  <p className="text-gray-400 text-sm mb-6 max-w-sm">Ask Sparky questions on the sidebar or watch it again.</p>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePlayPause();
                    }}
                    className="flex items-center gap-2 px-6 py-3 bg-brand-500 hover:bg-brand-600 text-white font-bold rounded-2xl transition transform hover:scale-105 shadow-lg shadow-brand-500/20"
                    title="Watch again"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                    </svg>
                    Watch Again
                  </button>
                </div>
              )}
            </div>
          </div>
        );

      case 'error':
      default:
        return (
          <div className="p-6 text-center flex flex-col items-center justify-center h-full">
            <InfoIcon className="mx-auto h-12 w-12 text-yellow-400" />
            <h3 className="mt-2 text-xl font-medium text-white">Playback Problem</h3>
            <div className="mt-2 text-sm text-gray-300">
              <p>{errorMessage || "This video can't be played right now."}</p>
              {failedProgressRef.current ? (
                <button
                  type="button"
                  onClick={retryFailedProgress}
                  className="mt-4 rounded-xl bg-brand-500 px-4 py-2 font-bold text-white hover:bg-brand-600"
                >
                  Retry secure playback
                </button>
              ) : (
                <p className="mt-2">Please try again later or request your parent to re-share.</p>
              )}
            </div>
          </div>
        );
    }
  };

  const activeUserReaction = isChild ? playback.userReaction : localVideo.userReaction;
  const activeChatHistory = isChild ? (playback.chatHistory || []) : (localVideo.chatHistory || []);
  const playbackTotalDuration = playback.totalDuration || localVideo.totalDuration || 180;
  const watchPercentage = Math.min(100, (playback.positionSeconds / playbackTotalDuration) * 100);

  const handleClose = () => {
    stopWatchTimer();
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-30 flex items-center justify-center p-4 animate-fade-in">
      <div role="dialog" aria-modal="true" aria-label={video.title} className="glass-panel rounded-3xl shadow-2xl w-full max-w-[96vw] h-[92dvh] flex flex-col overflow-hidden border border-white/10">
        <div className="flex justify-between items-center p-5 border-b border-white/10 bg-white/5">
          <div className="flex items-center gap-3 truncate">
            {hasCleanMedia && (
              <span className="px-2.5 py-1 bg-green-500/20 text-green-400 text-xs font-bold rounded-lg border border-green-500/30 flex items-center gap-1">
                <span>🛡️</span> Clean Ad-Free Stream
              </span>
            )}
            <h2 className="text-2xl font-bold text-gray-800 dark:text-white truncate">{video.title}</h2>
          </div>
          <button onClick={handleClose} className="p-2 rounded-full hover:bg-white/10 text-gray-500 hover:text-gray-800 dark:hover:text-white transition" title="Close video player">
            <CloseIcon className="w-6 h-6" />
          </button>
        </div>

        {interactionError && (
          <div role="alert" className="bg-red-600 px-5 py-2 text-center text-sm font-semibold text-white">
            {interactionError}
          </div>
        )}

        <div className="flex-grow min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
          {/* Video Section */}
          <div className="w-full flex-none lg:flex-1 min-h-0 p-4 sm:p-6 flex flex-col lg:overflow-y-auto custom-scrollbar bg-black/5">
            <div className="aspect-video w-full rounded-2xl overflow-hidden bg-black shadow-lg flex items-center justify-center text-white ring-1 ring-white/10">
              {renderPlayer()}
            </div>
            
            <div className="mt-6 max-w-5xl mx-auto w-full">
              <div className="flex items-center mb-4">
                <img src={video.sender.avatarUrl} alt={video.sender.name} className="w-12 h-12 rounded-full mr-4 border-2 border-brand-200" />
                <div>
                  <p className="font-bold text-lg text-gray-800 dark:text-gray-100">From {video.sender.name}</p>
                </div>
              </div>
              <p className="text-gray-700 dark:text-gray-300 text-lg leading-relaxed">{video.summary}</p>
            </div>

            <div className="mt-6 pt-6 border-t border-gray-200 dark:border-gray-700/50 max-w-5xl mx-auto w-full">
              <h4 className="font-bold text-gray-800 dark:text-white mb-3">Your Reaction</h4>
              <div className="flex space-x-4">
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => handleReaction(ReactionType.LOVE)}
                  title="Love this video"
                  className={clsx(
                    "flex items-center space-x-2 transition px-6 py-3 rounded-full font-semibold shadow-sm",
                    activeUserReaction === ReactionType.LOVE
                      ? 'text-white bg-pink-500 shadow-pink-500/30'
                      : 'text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-800 hover:bg-pink-100 dark:hover:bg-gray-700'
                  )}
                >
                  <LoveIcon className="w-6 h-6" /> <span>Love it ({localVideo.reactions.love})</span>
                </motion.button>
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => handleReaction(ReactionType.DISLIKE)}
                  title="Dislike this video"
                  className={clsx(
                    "flex items-center space-x-2 transition px-6 py-3 rounded-full font-semibold shadow-sm",
                    activeUserReaction === ReactionType.DISLIKE
                      ? 'text-white bg-blue-500 shadow-blue-500/30'
                      : 'text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-800 hover:bg-blue-100 dark:hover:bg-gray-700'
                  )}
                >
                  <DislikeIcon className="w-6 h-6" /> <span>Didn't like it ({localVideo.reactions.dislike})</span>
                </motion.button>
              </div>
            </div>

            <div className="mt-6 max-w-5xl mx-auto w-full">
              <div className="flex justify-between items-end mb-2">
                <h4 className="font-bold text-gray-800 dark:text-white">Watch Progress</h4>
                <p className="text-sm font-medium text-gray-500 dark:text-gray-400">{Math.floor(playback.watchDuration / 60)}m {playback.watchDuration % 60}s watched</p>
              </div>
              <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-3 overflow-hidden">
                <motion.div
                  className="bg-brand-500 h-full rounded-full"
                  initial={{ width: 0 }}
                  animate={{ width: `${watchPercentage}%` }}
                  transition={{ type: "spring", stiffness: 50 }}
                />
              </div>
            </div>

            {currentUser.role === 'parent' && (
              <div className="mt-6 pt-6 border-t border-gray-200 dark:border-gray-700/50 max-w-5xl mx-auto w-full">
                <h4 className="font-bold text-gray-800 dark:text-white mb-3">Admin Actions</h4>
                <button
                  onClick={handleDeleteClick}
                  title="Permanently delete this video"
                  className="flex items-center space-x-2 transition px-5 py-2.5 rounded-xl text-red-600 bg-red-50 dark:bg-red-900/20 font-semibold hover:bg-red-100 dark:hover:bg-red-900/40 border border-red-200 dark:border-red-800"
                >
                  <TrashIcon className="w-5 h-5" /> <span>Delete Video</span>
                </button>
              </div>
            )}
          </div>

          {/* Sidebar Section (Sparky AI Chat / Parent Comments) */}
          <div className="w-full lg:w-[400px] flex-none border-t lg:border-t-0 lg:border-l border-gray-200 dark:border-gray-700/50 flex flex-col h-[28rem] lg:h-full min-h-0 bg-gray-50/50 dark:bg-black/20">
            <div className="flex border-b border-gray-200 dark:border-gray-700/50 p-2 items-center justify-between">
              <div className="flex flex-1 space-x-1">
                <button
                  onClick={() => setActiveTab('chat')}
                  className={clsx(
                    "flex-1 p-3 rounded-xl font-bold text-sm transition-all flex items-center justify-center gap-2",
                    activeTab === 'chat'
                      ? 'bg-white dark:bg-gray-800 text-brand-600 dark:text-brand-400 shadow-sm'
                      : 'text-gray-500 hover:bg-white/50 dark:hover:bg-white/5'
                  )}
                >
                  <span>🤖</span> Ask Sparky AI
                </button>
                {!isChild && (
                  <button
                    onClick={() => setActiveTab('comments')}
                    className={clsx(
                      "flex-1 p-3 rounded-xl font-bold text-sm transition-all",
                      activeTab === 'comments'
                        ? 'bg-white dark:bg-gray-800 text-brand-600 dark:text-brand-400 shadow-sm'
                        : 'text-gray-500 hover:bg-white/50 dark:hover:bg-white/5'
                    )}
                  >
                    Family Notes
                  </button>
                )}
              </div>

              {activeTab === 'chat' && (
                <button
                  onClick={() => {
                    setIsVoiceEnabled(!isVoiceEnabled);
                    if (isVoiceEnabled && 'speechSynthesis' in window) {
                      window.speechSynthesis.cancel();
                    }
                  }}
                  title={isVoiceEnabled ? "Mute Sparky's Voice" : "Enable Sparky's Voice"}
                  className="p-2 ml-2 text-gray-500 hover:text-brand-600 hover:bg-white dark:hover:bg-gray-800 rounded-xl transition text-base flex items-center gap-1 text-xs font-bold"
                >
                  <span>{isVoiceEnabled ? '🔊' : '🔇'}</span>
                  <span className="hidden sm:inline text-[11px] text-gray-400">{isVoiceEnabled ? 'Voice On' : 'Muted'}</span>
                </button>
              )}
            </div>

            {isListening && (
              <div className="px-4 py-2 bg-gradient-to-r from-rose-500/15 to-orange-500/15 border-b border-rose-500/20 flex items-center justify-center gap-2 text-xs font-extrabold text-rose-500 animate-pulse">
                <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-ping" />
                Listening to you... Speak to Sparky!
              </div>
            )}

            <div className="flex-grow overflow-y-auto p-4 space-y-4 custom-scrollbar">
              {activeTab === 'chat' ? (
                <>
                  {activeChatHistory.map(msg => (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      key={msg.id}
                      className={`flex items-end space-x-2 ${msg.author === 'user' ? 'justify-end' : 'justify-start'}`}
                    >
                      {msg.author === 'ai' && <div className="w-8 h-8 rounded-full bg-brand-100 dark:bg-brand-900 flex items-center justify-center text-brand-600"><RobotIcon className="w-5 h-5" /></div>}
                      <div className={clsx(
                        "rounded-2xl p-4 max-w-[85%] shadow-sm",
                        msg.author === 'user'
                          ? 'bg-brand-500 text-white rounded-br-none'
                          : 'bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 rounded-bl-none'
                      )}>
                        {msg.isLoading ? (
                          <div className="flex items-center space-x-1">
                            <span className="w-2 h-2 bg-current rounded-full animate-bounce" />
                            <span className="w-2 h-2 bg-current rounded-full animate-bounce delay-75" />
                            <span className="w-2 h-2 bg-current rounded-full animate-bounce delay-150" />
                          </div>
                        ) : (
                          <p className="text-sm leading-relaxed">{msg.text}</p>
                        )}
                      </div>
                      {msg.author === 'user' && <img src={currentUser.avatarUrl} alt={currentUser.name} className="w-8 h-8 rounded-full shadow-sm" />}
                    </motion.div>
                  ))}
                  <div ref={chatEndRef} />
                </>
              ) : (
                !isChild && (
                  <>
                    {localVideo.comments.map(comment => (
                      <motion.div
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        key={comment.id}
                        className={`flex flex-col ${comment.author.id === currentUser.id ? 'items-end' : 'items-start'}`}
                      >
                        <div className={clsx(
                          "rounded-2xl p-3 max-w-[85%] shadow-sm",
                          comment.author.id === currentUser.id
                            ? 'bg-brand-500 text-white rounded-br-none'
                            : 'bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 rounded-bl-none'
                        )}>
                          <p className="text-sm">{comment.text}</p>
                        </div>
                        <span className="text-xs text-gray-400 mt-1 font-medium px-1">{comment.author.name} • {comment.timestamp}</span>
                      </motion.div>
                    ))}
                    <div ref={commentsEndRef} />
                  </>
                )
              )}
            </div>

            <div className="p-4 bg-white dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700">
              <form onSubmit={activeTab === 'chat' ? handleSendChatMessage : handleAddComment} className="flex items-center space-x-2">
                {activeTab === 'chat' && speechSupported && (
                  <button
                    type="button"
                    onClick={toggleListening}
                    disabled={isAiThinking}
                    title={isListening ? "Listening... (Tap to stop)" : "Speak to Sparky (Tap to speak)"}
                    className={clsx(
                      "p-3 rounded-xl transition-all flex items-center justify-center flex-shrink-0",
                      isListening
                        ? 'bg-red-500 text-white animate-pulse shadow-lg shadow-red-500/40'
                        : 'bg-brand-50 hover:bg-brand-100 dark:bg-gray-700 dark:hover:bg-gray-600 text-brand-600 dark:text-brand-300'
                    )}
                  >
                    <span className="text-lg">{isListening ? '🔴' : '🎙️'}</span>
                  </button>
                )}
                <input
                  type="text"
                  maxLength={activeTab === 'chat' ? 2_000 : 500}
                  value={activeTab === 'chat' ? chatInput : newComment}
                  onChange={(e) => activeTab === 'chat' ? setChatInput(e.target.value) : setNewComment(e.target.value)}
                  placeholder={
                    activeTab === 'chat'
                      ? (isListening ? "Listening... speak now!" : "Ask Sparky about this video...")
                      : "Add a private note..."
                  }
                  className="w-full px-4 py-3 bg-gray-100 dark:bg-gray-700 rounded-xl border border-transparent focus:border-brand-500 focus:bg-white dark:focus:bg-gray-800 focus:outline-none transition text-gray-800 dark:text-gray-200 placeholder-gray-400 text-sm"
                  disabled={activeTab === 'chat' && isAiThinking}
                />
                <button
                  type="submit"
                  aria-label="Send message"
                  className="bg-brand-500 text-white p-3 rounded-xl hover:bg-brand-600 transition shadow-lg shadow-brand-500/30 disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
                  disabled={(activeTab === 'chat' && isAiThinking) || (activeTab === 'comments' && isChild)}
                >
                  <SendIcon className="w-5 h-5" />
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default VideoPlayerView;
