export interface User {
  id: string;
  name: string;
  avatarUrl: string;
  role: 'parent' | 'child';
  status: 'active' | 'pending';
  /** Ephemeral, returned only when a parent creates or resets a child login. */
  joinPin?: string;
  email?: string;
  suspended?: boolean; // If true, child cannot login
  lastActive?: Date; // Track when user was last active
  relationship?: string; // Custom title (e.g., 'Mom', 'Grandpa')
  /** Ephemeral, server-issued invitation details. Never persisted in Firestore. */
  inviteUrl?: string;
  inviteExpiresAt?: string;
  inviteDeliveryStatus?: 'sent' | 'pending' | 'failed';
  inviteMailtoUrl?: string;
}

export enum ReactionType {
  LOVE = 'love',
  DISLIKE = 'dislike',
}

export interface Comment {
  id: string;
  author: User;
  text: string;
  timestamp: string;
}

export interface ChatMessage {
  id: string;
  author: 'user' | 'ai';
  text: string;
  isLoading?: boolean;
}

export type VideoPlatform = 'youtube' | 'instagram' | 'tiktok' | 'twitter' | 'facebook' | 'unknown';

export type PlaybackStatus = 'unseen' | 'in_progress' | 'seen';

/**
 * Playback state belongs to one child, not to the shared video record.  The
 * legacy fields on Video are intentionally retained while existing Firestore
 * documents are migrated.
 */
export interface ChildPlaybackState {
  status: PlaybackStatus;
  watchDuration: number;
  positionSeconds: number;
  totalDuration?: number;
  lastWatchedAt?: string;
  userReaction?: ReactionType | null;
  chatHistory?: ChatMessage[];
  contentGeneration?: number;
}

export interface PlaybackProgressUpdate {
  /** Stable retry key so a lost HTTP response cannot double-count screen time. */
  eventId?: string;
  videoId: string;
  childId?: string;
  watchedSecondsDelta: number;
  positionSeconds: number;
  totalDuration: number;
  status: PlaybackStatus;
  occurredAt: string;
  /** Family reset generation captured when playback occurred. */
  contentGeneration?: number;
}

export interface DailyWatchState {
  seconds: number;
  date: string;
  updatedAt?: string;
  contentGeneration?: number;
}

export interface Video {
  /** Unique id for this saved share. Do not reuse a platform's content id. */
  id: string;
  /** Platform content id used for embeds/thumbnails (legacy records use id). */
  sourceVideoId?: string;
  url: string;
  title: string;
  summary: string;
  sender: User;
  senderId?: string;
  recipients: User[];
  recipientIds?: string[];
  status: 'unseen' | 'seen';
  watchDuration: number; // in seconds
  totalDuration: number; // in seconds, reported by provider/media metadata
  platform: VideoPlatform; // Platform the video is from
  embedUrl?: string; // Pre-computed safe embed URL
  thumbnailUrl?: string; // Platform-specific thumbnail
  reactions: {
    [ReactionType.LOVE]: number;
    [ReactionType.DISLIKE]: number;
  };
  userReaction?: ReactionType | null;
  comments: Comment[];
  chatHistory?: ChatMessage[];
  /** Short-lived clean-media URL. Refresh it from mediaReference before expiry. */
  localVideoUrl?: string;
  /** Non-secret `familyId/filename.mp4` reference used to request playback URLs. */
  mediaReference?: string;
  /** ISO timestamp for localVideoUrl. Legacy records may omit it. */
  mediaUrlExpiresAt?: string;
  playbackMode?: 'embed' | 'local';
  /** Generation captured when this content operation began. */
  contentGeneration?: number;
  /** Per-child state. Legacy documents may only have status/watchDuration. */
  childPlayback?: Record<string, ChildPlaybackState>;
}

export const getVideoSourceId = (video: Video): string => video.sourceVideoId || video.id;

export const getVideoPlaybackState = (video: Video, user?: Pick<User, 'id' | 'role'> | null): ChildPlaybackState => {
  const childState = user?.role === 'child' ? video.childPlayback?.[user.id] : undefined;
  if (childState) {
    return {
      ...childState,
      status: childState.status || 'unseen',
      watchDuration: Math.max(0, childState.watchDuration || 0),
      positionSeconds: Math.max(0, childState.positionSeconds || 0),
      totalDuration: childState.totalDuration || video.totalDuration || 0,
    };
  }

  return {
    status: video.status === 'seen' ? 'seen' : (video.watchDuration > 0 ? 'in_progress' : 'unseen'),
    watchDuration: Math.max(0, video.watchDuration || 0),
    positionSeconds: Math.max(0, Math.min(video.watchDuration || 0, video.totalDuration || Number.MAX_SAFE_INTEGER)),
    totalDuration: video.totalDuration || 0,
    userReaction: video.userReaction,
    chatHistory: video.chatHistory,
  };
};

export const withVideoPlaybackState = (
  video: Video,
  user: Pick<User, 'id' | 'role'>,
  playback: ChildPlaybackState,
): Video => {
  if (user.role !== 'child') {
    return {
      ...video,
      status: playback.status === 'seen' ? 'seen' : 'unseen',
      watchDuration: playback.watchDuration,
      totalDuration: playback.totalDuration || video.totalDuration,
      userReaction: playback.userReaction,
      chatHistory: playback.chatHistory,
    };
  }

  return {
    ...video,
    childPlayback: {
      ...(video.childPlayback || {}),
      [user.id]: playback,
    },
  };
};

export interface Subscription {
  id: string;
  name: string;
  avatarUrl: string;
  description: string;
  channelUrl?: string;
  platform?: 'youtube' | 'instagram' | 'tiktok' | 'facebook' | 'x' | 'rss' | 'website';
  externalChannelId?: string;
  feedUrl?: string;
  lastRefreshedAt?: string;
  contentGeneration?: number;
}

export interface RecommendedVideo {
  videoId: string;
  title: string;
}

export interface Wish {
  id: string;
  text: string;
  status: 'pending' | 'fulfilled';
  author: User;
  /** Stable owner field for normalized storage; falls back to author.id. */
  authorId?: string;
  timestamp: string;
  recommendations?: RecommendedVideo[];
  isLoadingRecommendations?: boolean;
  contentGeneration?: number;
}

export interface ChildControlOverride {
  dailyTimeLimit?: number; // in minutes
  schedule?: {
    start: string;
    end: string;
  };
  weekendBonusMinutes?: number;
}

export interface ParentalControls {
  dailyTimeLimit: number; // default in minutes
  schedule: {
    start: string; // "HH:MM" format
    end: string; // "HH:MM" format
  };
  isEnabled: boolean;
  strictPrivacy: boolean;
  childOverrides?: { [childId: string]: ChildControlOverride };
  weekendExtraMinutes?: number;
  contentGeneration?: number;
}

// Visual layout data for the family tree
export interface TreeGraphData {
  nodes: {
    id: string; // matches User.id
    position: { x: number; y: number };
    data: { label: string; avatarUrl: string; role: string }; // Cached display data
  }[];
  edges: {
    id: string;
    source: string;
    target: string;
    label?: string; // e.g. "Parent of", "Sibling"
  }[];
}

export interface Family {
  id: string;
  name: string;
  members: User[];
  avatarUrl: string;
  ownerId: string; // ID of the parent who created the family
  treeGraph?: TreeGraphData; // Visual family tree layout
  sharingRules?: { [senderId: string]: string[] }; // senderId -> allowedRecipientIds[]
  schemaVersion?: number;
  timezone?: string;
  deletionPending?: boolean;
  /** Monotonically increases before each whole-family content reset. */
  contentGeneration?: number;
  /** Server write barrier while a whole-family content reset is running. */
  contentResetInProgress?: boolean;
}

export interface AppData {
  videos: Video[];
  subscriptions: Subscription[];
  wishes: Wish[];
  parentalControls: ParentalControls;
  dailyWatchTime: number;
  /** Per-child daily usage; dailyWatchTime remains for legacy documents. */
  dailyWatchTimeByChild?: Record<string, DailyWatchState>;
  lastResetDate: string;
}
