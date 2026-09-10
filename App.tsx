import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import Header from './components/Header';
import AddVideoForm from './components/AddVideoForm';
import VideoPlayerView from './components/VideoPlayerView';
import Sidebar from './components/Sidebar';
import HomeView from './components/HomeView';
import HistoryView from './components/HistoryView';
import SubscriptionsView from './components/SubscriptionsView';
import AddSubscriptionForm from './components/AddSubscriptionForm';
import WishlistView from './components/WishlistView';
import SettingsView from './components/SettingsView';
import LockedScreenView from './components/LockedScreenView';
import SkeletonLoader from './components/SkeletonLoader';
import LoginView from './components/LoginView';
import RegisterView from './components/RegisterView';
import ChildLoginView from './components/ChildLoginView';
import FamilyView from './components/FamilyView';
import OfflineIndicator from './components/OfflineIndicator';
import ParentPinModal from './components/ParentPinModal';
import { TrashIcon } from './components/icons';
import { Video, Subscription, Wish, ParentalControls, Family, User, DailyWatchState, PlaybackProgressUpdate } from './types';
import { getRecommendedVideosForWish } from './services/geminiService';
import { listenForForegroundPush, registerForPushNotifications, showLocalNotification, trustedNotificationPath, unregisterPushNotifications } from './services/notificationService';
import getInitialData from './utils/data';
import { extractCleanUrl } from './utils/videoUrlParser';
import { auth, signOut, sendVerificationEmail, onAuthStateChanged } from './services/firebase';
import {
  activateChildSession,
  bootstrapParentFamily,
  checkParentPin,
  configureParentPin,
  createChildProfile,
  deleteAdultMember,
  deleteChildProfile,
  deleteFamilySubscription,
  deleteFamilyVideo,
  deleteFamilyWish,
  deleteOwnedFamily,
  getAuthenticatedSession,
  getPlaybackStatus,
  flushPendingPlaybackProgress,
  parentPinIsConfigured,
  persistPlaybackProgress,
  persistVideoInteraction,
  requestAdultAiHelp,
  resetOwnedFamilyContent,
  resetChildCredential,
  setChildSuspended,
  updateAdultOrChildProfile,
} from './services/familyApi';
import {
  saveParentalControls,
  saveSubscription,
  saveVideo,
  saveWish,
  subscribeToNormalizedData,
  subscribeToNormalizedFamily,
  updateFamilyConfiguration,
} from './services/dataRepository';
import { acceptFamilyInvitation, sendFamilyInvitation } from './services/emailService';
import { refreshChannelSubscription } from './services/subscriptionService';
import { ApiError } from './services/apiClient';
import { clearAllMediaCache, removeCachedVideo } from './services/mediaCacheService';
import { Capacitor } from '@capacitor/core';
import { clearPendingRegistration, pendingRegistrationNameFor } from './services/registrationState';

const FamilyTreeView = React.lazy(() => import('./components/FamilyTreeView'));
const PARENT_PREVIEW_LOCK_KEY = 'haevn_parent_preview_lock';

interface ParentPreviewLock {
  familyId: string;
  childId: string;
}

const readParentPreviewLock = (): ParentPreviewLock | null => {
  try {
    const parsed = JSON.parse(localStorage.getItem(PARENT_PREVIEW_LOCK_KEY) || 'null') as Partial<ParentPreviewLock> | null;
    return parsed && typeof parsed.familyId === 'string' && typeof parsed.childId === 'string'
      ? { familyId: parsed.familyId, childId: parsed.childId }
      : null;
  } catch {
    return null;
  }
};

const saveParentPreviewLock = (lock: ParentPreviewLock | null): void => {
  if (lock) localStorage.setItem(PARENT_PREVIEW_LOCK_KEY, JSON.stringify(lock));
  else localStorage.removeItem(PARENT_PREVIEW_LOCK_KEY);
};

const newClientRecordId = (): string => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const random = new Uint32Array(4);
  globalThis.crypto?.getRandomValues?.(random);
  return `${Date.now()}_${Array.from(random).map(value => value.toString(16)).join('')}`;
};

// Auth view type
type AuthView = 'login' | 'register' | 'child-login';

const dateKeyInTimeZone = (timestamp: number, timeZone = 'America/Chicago'): string => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(timestamp));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return new Date(timestamp).toISOString().slice(0, 10);
  }
};

const familyContentGeneration = (family: Family): number =>
  Number.isInteger(family.contentGeneration) && Number(family.contentGeneration) >= 0
    ? Number(family.contentGeneration)
    : 0;

const requireWritableFamilyContent = (family: Family): number => {
  if (family.contentResetInProgress) {
    throw new Error('Family content is being reset. Wait for it to finish, then try again.');
  }
  return familyContentGeneration(family);
};


const App: React.FC = () => {
  const [isLoading, setIsLoading] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [currentFamily, setCurrentFamily] = useState<Family | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);

  // Auth view state (for switching between login screens)
  const [authView, setAuthView] = useState<AuthView>('login');
  const [authError, setAuthError] = useState('');
  const [actionError, setActionError] = useState('');
  const [foregroundNotification, setForegroundNotification] = useState<{
    title: string;
    body: string;
    path: string | null;
  } | null>(null);
  const foregroundNotificationTimerRef = React.useRef<number | null>(null);

  // App data states
  const [videos, setVideos] = useState<Video[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [wishes, setWishes] = useState<Wish[]>([]);
  const [parentalControls, setParentalControls] = useState<ParentalControls>(getInitialData().parentalControls);
  const [dailyWatchTime, setDailyWatchTime] = useState<number>(0);
  const [dailyWatchTimeByChild, setDailyWatchTimeByChild] = useState<Record<string, DailyWatchState>>({});
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [serverPlaybackLock, setServerPlaybackLock] = useState<{
    locked: boolean;
    reason: 'timeLimit' | 'schedule' | null;
    date: string;
  } | null>(null);
  const [childPlaybackPolicyReady, setChildPlaybackPolicyReady] = useState(false);

  const [selectedVideo, setSelectedVideo] = useState<Video | null>(null);
  const [currentView, setCurrentView] = useState<'home' | 'history' | 'subscriptions' | 'wishlist' | 'settings' | 'family'>('home');
  const [isAddVideoOpen, setIsAddVideoOpen] = useState(false);
  const [isAddSubOpen, setIsAddSubOpen] = useState(false);
  const [isFamilyTreeOpen, setIsFamilyTreeOpen] = useState(false);
  const [selectedFamilyMemberId, setSelectedFamilyMemberId] = useState<string>();
  const [videoFormData, setVideoFormData] = useState<{ url: string, title: string } | undefined>(undefined);
  const [videoToDelete, setVideoToDelete] = useState<string | null>(null);
  const [isDeletingVideo, setIsDeletingVideo] = useState(false);
  const deletingVideoRef = React.useRef(false);
  const [searchQuery, setSearchQuery] = useState('');

  // View mode state for parent to preview as child
  const [viewMode, setViewMode] = useState<'parent' | 'child'>('parent');
  const [previewChildId, setPreviewChildId] = useState<string>('');
  const [showPinModal, setShowPinModal] = useState<'setup' | 'verify' | 'change' | null>(null);
  const [needsPinSetup, setNeedsPinSetup] = useState(false);
  const accountDeletionInProgressRef = React.useRef(false);
  const familyDateKey = useMemo(
    () => dateKeyInTimeZone(clockTick, currentFamily?.timezone),
    [clockTick, currentFamily?.timezone]
  );

  // HAEVN owns both adult sessions and server-issued child sessions. The
  // backend is the only authority for family membership.
  useEffect(() => {
    let cancelled = false;
    let authVersion = 0;
    const clearLoadedFamilyData = () => {
      setVideos([]);
      setSubscriptions([]);
      setWishes([]);
      setDailyWatchTime(0);
      setDailyWatchTimeByChild({});
      setSelectedVideo(null);
      setServerPlaybackLock(null);
      setChildPlaybackPolicyReady(false);
      setPreviewChildId('');
      setViewMode('parent');
    };
    const unsubscribe = onAuthStateChanged(auth, async firebaseUser => {
      if (cancelled) return;
      const version = ++authVersion;
      const isCurrentSession = () => !cancelled && version === authVersion;
      setIsLoading(true);
      setIsLoggingIn(false);
      if (firebaseUser) setAuthError('');
      clearLoadedFamilyData();

      const authLink = new URL(window.location.href);
      if (firebaseUser && authLink.searchParams.get('reset_password') === '1' && authLink.searchParams.has('token')) {
        await signOut();
        return;
      }

      if (!firebaseUser) {
        setCurrentUser(null);
        setCurrentFamily(null);
        localStorage.removeItem('haevn_active_access_scope');
        localStorage.removeItem('haevn_offline_family_meta');
        await clearAllMediaCache().catch(error => console.warn('Could not clear signed-out media cache', error));
        if (isCurrentSession()) setIsLoading(false);
        return;
      }

      try {
        let session = await getAuthenticatedSession();
        if (!isCurrentSession()) return;
        const inviteToken = sessionStorage.getItem('haevn_pending_invite_token')
          || new URL(window.location.href).searchParams.get('invite_token');
        if (inviteToken) sessionStorage.setItem('haevn_pending_invite_token', inviteToken);

        if (!session && inviteToken) {
          try {
            await acceptFamilyInvitation(inviteToken);
            if (!isCurrentSession()) return;
            sessionStorage.removeItem('haevn_pending_invite_token');
            session = await getAuthenticatedSession();
          } catch (error) {
            if (error instanceof ApiError && error.code === 'email_verification_required') {
              try {
                await sendVerificationEmail(inviteToken);
                setAuthError('Verify the invited email address, then sign in again to accept the invitation. A verification email has been sent.');
              } catch {
                setAuthError('Verify the invited email address, then sign in again to accept the invitation. The verification email could not be sent; retry from the parent sign-in screen.');
              }
              await signOut();
              return;
            }
            if (!(error instanceof ApiError) || error.status < 500) {
              sessionStorage.removeItem('haevn_pending_invite_token');
            }
            throw error;
          }
        } else if (session && inviteToken) {
          sessionStorage.removeItem('haevn_pending_invite_token');
          setAuthError('This account already belongs to a family, so the additional invitation was not accepted.');
        }

        if (!isCurrentSession()) return;
        if (!session) {
          const pendingDisplayName = pendingRegistrationNameFor(firebaseUser.email);
          const family = await bootstrapParentFamily(firebaseUser.displayName || pendingDisplayName || undefined);
          const member = family.members.find(candidate => candidate.id === firebaseUser.uid);
          if (!member) throw new Error('The new family did not contain its owner.');
          session = { familyId: family.id, role: 'parent', member, family };
        }

        if (!isCurrentSession()) return;
        if (session.family.deletionPending) {
          saveParentPreviewLock(null);
          setPreviewChildId('');
          setViewMode('parent');
          setCurrentView('settings');
        } else if (session.role === 'parent') {
          const previewLock = readParentPreviewLock();
          const lockedChild = previewLock?.familyId === session.familyId
            ? session.family.members.find(member => member.id === previewLock.childId && member.role === 'child' && !member.suspended)
            : undefined;
          if (lockedChild) {
            setPreviewChildId(lockedChild.id);
            setViewMode('child');
            setCurrentView('home');
          } else {
            saveParentPreviewLock(null);
          }
        } else {
          saveParentPreviewLock(null);
        }
        const nextAccessScope = `${session.familyId}:${session.member.id}:${familyContentGeneration(session.family)}`;
        const previousAccessScope = localStorage.getItem('haevn_active_access_scope');
        if (previousAccessScope !== nextAccessScope) {
          await clearAllMediaCache().catch(error => console.warn('Could not remove the previous media cache', error));
          if (!isCurrentSession()) return;
          localStorage.removeItem('haevn_offline_family_meta');
        }
        localStorage.setItem('haevn_active_access_scope', nextAccessScope);
        clearPendingRegistration(firebaseUser.email);
        setCurrentUser(session.member);
        setCurrentFamily(session.family);
      } catch (error) {
        if (!isCurrentSession()) return;
        console.error('Session initialization failed', error);
        const message = error instanceof Error ? error.message : 'Your HAEVN session could not be loaded.';
        setAuthError(message);
        setCurrentUser(null);
        setCurrentFamily(null);
        if (!accountDeletionInProgressRef.current) {
          await signOut().catch(() => undefined);
        }
      } finally {
        if (isCurrentSession()) setIsLoading(false);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // A content reset rotates the cache authorization scope. Once this device
  // learns the new generation, previously downloaded media becomes
  // unreachable and is removed rather than resurfacing from an offline cache.
  useEffect(() => {
    if (!currentFamily || !currentUser) return;
    const nextAccessScope = `${currentFamily.id}:${currentUser.id}:${familyContentGeneration(currentFamily)}`;
    const previousAccessScope = localStorage.getItem('haevn_active_access_scope');
    if (previousAccessScope === nextAccessScope) return;
    localStorage.setItem('haevn_active_access_scope', nextAccessScope);
    void clearAllMediaCache().catch(error => console.warn('Could not rotate the local media cache', error));
  }, [currentFamily?.id, currentFamily?.contentGeneration, currentUser?.id]);

  // Capture only opaque server invitation tokens. Legacy family-id links and
  // child PINs are intentionally never trusted from URLs.
  useEffect(() => {
    let removeNativeListener = () => undefined;
    const allowedViews = new Set(['home', 'history', 'subscriptions', 'wishlist', 'settings', 'family']);
    const consumeUrl = (rawUrl: string, isCurrentBrowserUrl = false) => {
      let url: URL;
      try {
        url = new URL(rawUrl, window.location.origin);
      } catch {
        return;
      }
      const trustedExternal = (url.protocol === 'haevn:' && url.hostname === 'open')
        || (url.protocol === 'https:'
          && !url.username
          && !url.password
          && (!url.port || url.port === '443')
          && ['gotohaevn.com', 'www.gotohaevn.com'].includes(url.hostname));
      if (!isCurrentBrowserUrl && !trustedExternal) return;

      const inviteToken = url.searchParams.get('invite_token');
      const requestedView = url.searchParams.get('view');
      const sharedText = url.searchParams.get('url') || url.searchParams.get('text');
      const sharedTitle = url.searchParams.get('title') || '';
      if (inviteToken) {
        sessionStorage.setItem('haevn_pending_invite_token', inviteToken);
        if (!isCurrentBrowserUrl && auth.currentUser) window.location.reload();
      }
      if (url.searchParams.has('invite')) {
        setAuthError('This invitation format is obsolete. Ask the family owner to send a new invitation.');
      }
      if (requestedView && allowedViews.has(requestedView)) {
        setCurrentView(requestedView as typeof currentView);
      }
      if (sharedText && sharedText.length <= 4_096) {
        const sharedVideoUrl = extractCleanUrl(sharedText);
        if (sharedVideoUrl.startsWith('http')) {
          setVideoFormData({ url: sharedVideoUrl, title: sharedTitle.slice(0, 300) });
          setIsAddVideoOpen(true);
        }
      }
      if (isCurrentBrowserUrl) {
        ['invite_token', 'invite', 'email', 'child_pin', 'view', 'url', 'text', 'title'].forEach(key => url.searchParams.delete(key));
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      }
    };

    consumeUrl(window.location.href, true);
    if (Capacitor.isNativePlatform()) {
      void import('@capacitor/app').then(async ({ App: NativeApp }) => {
        const launch = await NativeApp.getLaunchUrl();
        if (launch?.url) consumeUrl(launch.url);
        const listener = await NativeApp.addListener('appUrlOpen', event => consumeUrl(event.url));
        removeNativeListener = () => { void listener.remove(); };
      }).catch(error => console.warn('Native deep-link handling is unavailable', error));
    }
    return () => removeNativeListener();
  }, []);

  // Check if parent needs to set up PIN (after family is loaded)
  useEffect(() => {
    let disposed = false;
    const checkPinSetup = async () => {
      if (currentFamily && !currentFamily.deletionPending && currentUser && currentUser.role === 'parent') {
        try {
          const hasPinSet = await parentPinIsConfigured(currentFamily.id);
          if (!disposed && !hasPinSet) {
            setNeedsPinSetup(true);
            setShowPinModal('setup');
          }
        } catch (error) {
          if (!disposed) setActionError(error instanceof Error ? error.message : 'Parent PIN status could not be checked. Try child preview again when connected.');
        }
      }
    };
    void checkPinSetup();
    return () => { disposed = true; };
  }, [currentFamily?.id, currentFamily?.deletionPending, currentUser?.id, currentUser?.role]);

  // Handle view mode switching
  const handleSwitchToChildView = useCallback(async () => {
    const firstActiveChild = currentFamily?.members.find(member => member.role === 'child' && !member.suspended);
    if (!firstActiveChild) {
      alert('Create an active child profile before using child preview.');
      return;
    }
    try {
      if (!(await parentPinIsConfigured(currentFamily.id))) {
        setNeedsPinSetup(true);
        setShowPinModal('setup');
        return;
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not check your parent PIN. Please try again.');
      return;
    }
    const childId = currentFamily.members.some(member => member.id === previewChildId && member.role === 'child' && !member.suspended)
      ? previewChildId : firstActiveChild.id;
    setPreviewChildId(childId);
    saveParentPreviewLock({ familyId: currentFamily.id, childId });
    setSelectedVideo(null);
    setVideoToDelete(null);
    setIsAddVideoOpen(false);
    setIsAddSubOpen(false);
    setIsFamilyTreeOpen(false);
    setViewMode('child');
    setCurrentView('home');
  }, [currentFamily, previewChildId]);

  const handleSwitchToParentView = useCallback(async () => {
    if (!currentFamily || !currentUser) return;

    try {
      const hasPinSet = await parentPinIsConfigured(currentFamily.id);
      setShowPinModal(hasPinSet ? 'verify' : 'setup');
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not check your parent PIN. Please try again.');
    }
  }, [currentFamily, currentUser]);

  const handlePinSuccess = useCallback(async (pin: string): Promise<boolean> => {
    if (!currentFamily || !currentUser) return false;

    if (showPinModal === 'setup' || showPinModal === 'change') {
      await configureParentPin(currentFamily.id, pin);
      setNeedsPinSetup(false);
      // If we were in child view and just set up a PIN, return to parent view
      if (viewMode === 'child') {
        saveParentPreviewLock(null);
        setViewMode('parent');
      }
      setShowPinModal(null);
      return true;
    } else if (showPinModal === 'verify') {
      const isValid = await checkParentPin(currentFamily.id, pin);
      if (isValid) {
        saveParentPreviewLock(null);
        setViewMode('parent');
        setShowPinModal(null);
        return true;
      } else {
        return false;
      }
    }
    setShowPinModal(null);
    return true;
  }, [currentFamily, currentUser, showPinModal, viewMode]);

  const handlePinCancel = useCallback(() => {
    if (showPinModal === 'setup' && needsPinSetup) {
      // Can't cancel initial setup
      return;
    }
    setShowPinModal(null);
  }, [showPinModal, needsPinSetup]);

  const previewChild = currentFamily?.members.find(member =>
    member.id === previewChildId && member.role === 'child' && !member.suspended
  ) || currentFamily?.members.find(member => member.role === 'child' && !member.suspended);

  useEffect(() => {
    if (viewMode !== 'child' || currentUser?.role !== 'parent' || !currentFamily) return;
    if (!previewChild) {
      saveParentPreviewLock(null);
      setPreviewChildId('');
      setViewMode('parent');
      return;
    }
    if (previewChildId !== previewChild.id) setPreviewChildId(previewChild.id);
    saveParentPreviewLock({ familyId: currentFamily.id, childId: previewChild.id });
  }, [viewMode, currentUser?.role, currentFamily?.id, currentFamily?.members, previewChild?.id, previewChildId]);
  const effectiveUser = currentUser?.role === 'parent' && viewMode === 'child' && previewChild
    ? previewChild
    : currentUser;
  const isPreviewMode = Boolean(currentUser?.role === 'parent' && viewMode === 'child' && previewChild);
  const effectiveRole = currentUser?.role === 'parent' && viewMode === 'child' ? 'child' : currentUser?.role || 'child';
  const effectiveDailyWatchTime = effectiveUser?.role === 'child'
    ? dailyWatchTimeByChild[effectiveUser.id]?.seconds ?? dailyWatchTime
    : dailyWatchTime;

  useEffect(() => {
    if (effectiveRole === 'child' && currentView === 'family') setCurrentView('home');
    if (currentView !== 'family') setSelectedFamilyMemberId(undefined);
  }, [effectiveRole, currentView]);

  const invalidateRevokedSession = useCallback(async (message: string) => {
    setAuthError(message);
    setVideos([]);
    setSubscriptions([]);
    setWishes([]);
    setDailyWatchTime(0);
    setDailyWatchTimeByChild({});
    setSelectedVideo(null);
    setServerPlaybackLock(null);
    setChildPlaybackPolicyReady(false);
    setCurrentFamily(null);
    setCurrentUser(null);
    localStorage.removeItem('haevn_active_access_scope');
    localStorage.removeItem('haevn_offline_family_meta');
    saveParentPreviewLock(null);
    await clearAllMediaCache().catch(error => console.warn('Could not clear revoked session media', error));
    await signOut().catch(() => undefined);
  }, []);

  // Realtime normalized documents avoid whole-family last-write-wins updates.
  useEffect(() => {
    if (!currentFamily || !currentUser) return;

    let disposed = false;
    const handleSnapshotError = (error: Error) => {
      if (disposed) return;
      console.error('Realtime family sync failed', error);
      if (accountDeletionInProgressRef.current) return;
      if (currentUser.role === 'child') {
        setChildPlaybackPolicyReady(false);
        setSelectedVideo(null);
      }
      if ('code' in error && String((error as { code?: unknown }).code).includes('permission-denied')) {
        void getAuthenticatedSession().then(session => {
          if (disposed) return;
          if (session === null) return invalidateRevokedSession('This family membership is no longer active.');
          setCurrentFamily(session.family);
          setCurrentUser(session.member);
          return undefined;
        }).catch(() => undefined);
      }
    };

    const unsubFamily = currentUser.role === 'parent'
      ? subscribeToNormalizedFamily(currentFamily.id, updatedFamily => {
          if (!disposed) setCurrentFamily(updatedFamily);
        }, handleSnapshotError)
      : () => undefined;

    const unsubData = subscribeToNormalizedData(currentFamily, currentUser, data => {
      if (!disposed && data) {
        setVideos(data.videos || []);
        setSubscriptions(data.subscriptions || []);
        setWishes(data.wishes || []);
        setParentalControls(data.parentalControls || getInitialData().parentalControls);
        setDailyWatchTime(data.dailyWatchTime || 0);
        setDailyWatchTimeByChild(data.dailyWatchTimeByChild || {});
      }
    }, handleSnapshotError);

    return () => {
      disposed = true;
      unsubFamily();
      unsubData();
    };
  }, [
    currentFamily?.id,
    currentFamily?.schemaVersion,
    currentFamily?.contentGeneration,
    currentFamily?.contentResetInProgress,
    currentUser?.id,
    currentUser?.role,
    familyDateKey,
    invalidateRevokedSession,
  ]);

  useEffect(() => {
    setDailyWatchTime(0);
    setDailyWatchTimeByChild({});
  }, [familyDateKey, currentUser?.id]);

  useEffect(() => {
    if (!selectedVideo) return;
    const latest = videos.find(video => video.id === selectedVideo.id);
    setSelectedVideo(latest || null);
  }, [videos, selectedVideo?.id]);

  // Check membership periodically and whenever the app becomes visible. This
  // covers child credential resets as well as adult removal on another device.
  useEffect(() => {
    if (!currentUser) return;
    let disposed = false;
    let verifying = false;
    const verifySession = async () => {
      if (verifying || disposed) return;
      verifying = true;
      const session = await getAuthenticatedSession().catch(() => undefined);
      verifying = false;
      if (disposed) return;
      if (session === null) {
        await invalidateRevokedSession('This family membership was signed out by an administrator.');
        return;
      }
      if (session) {
        setCurrentFamily(session.family);
        setCurrentUser(session.member);
      }
    };
    const interval = window.setInterval(() => void verifySession(), 60_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void verifySession();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [currentUser?.id, currentUser?.role, invalidateRevokedSession]);

  useEffect(() => {
    if (currentUser?.role !== 'child' || !currentFamily) {
      setServerPlaybackLock(null);
      setChildPlaybackPolicyReady(false);
      return;
    }
    let disposed = false;
    setChildPlaybackPolicyReady(false);
    const refreshStatus = async () => {
      try {
        await flushPendingPlaybackProgress(currentFamily.id);
        const result = await getPlaybackStatus(currentFamily.id);
        if (disposed) return;
        if (Number.isInteger(result.contentGeneration)
          && Number(result.contentGeneration) !== familyContentGeneration(currentFamily)) {
          setCurrentFamily(current => current ? {
            ...current,
            contentGeneration: Number(result.contentGeneration),
            contentResetInProgress: false,
          } : current);
        }
        setDailyWatchTime(result.totalUsageSeconds);
        setDailyWatchTimeByChild(current => ({
          ...current,
          [currentUser.id]: { seconds: result.totalUsageSeconds, date: result.date },
        }));
        setServerPlaybackLock({ locked: result.locked, reason: result.reason, date: result.date });
        setChildPlaybackPolicyReady(true);
        if (result.locked) setSelectedVideo(null);
      } catch (error) {
        console.warn('Could not refresh server playback status', error);
        if (!disposed) {
          setChildPlaybackPolicyReady(false);
          setSelectedVideo(null);
        }
      }
    };
    void refreshStatus();
    const interval = window.setInterval(() => void refreshStatus(), 30_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshStatus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [currentFamily?.id, currentFamily?.contentGeneration, currentUser?.id, currentUser?.role]);

  useEffect(() => {
    if (!currentUser) return;
    let disposed = false;
    let unsubscribe = () => undefined;
    void listenForForegroundPush(payload => {
      // Web foreground messages already use the service-worker notification
      // path. Native messages also get an in-app surface so delivery remains
      // visible even if an OS presentation option is suppressed.
      if (!Capacitor.isNativePlatform()) return;
      const title = payload.notification?.title?.trim() || 'HAEVN';
      const body = payload.notification?.body?.trim() || '';
      setForegroundNotification({
        title,
        body,
        path: trustedNotificationPath(payload.data?.link),
      });
      if (foregroundNotificationTimerRef.current !== null) {
        window.clearTimeout(foregroundNotificationTimerRef.current);
      }
      foregroundNotificationTimerRef.current = window.setTimeout(() => {
        setForegroundNotification(null);
        foregroundNotificationTimerRef.current = null;
      }, 6_000);
    }).then(stop => {
      if (disposed) stop();
      else unsubscribe = stop;
    }).catch(error => console.warn('Foreground notification listener unavailable', error));
    return () => {
      disposed = true;
      unsubscribe();
      if (foregroundNotificationTimerRef.current !== null) {
        window.clearTimeout(foregroundNotificationTimerRef.current);
        foregroundNotificationTimerRef.current = null;
      }
      setForegroundNotification(null);
    };
  }, [currentUser?.id]);

  useEffect(() => {
    const interval = window.setInterval(() => setClockTick(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);

  const handleSwitchProfile = useCallback(() => {
    handleLogout();
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await unregisterPushNotifications().catch(error => {
        console.warn('Could not unregister this device before sign-out', error);
      });
      await clearAllMediaCache().catch(error => console.warn('Could not clear local media before sign-out', error));
      localStorage.removeItem('haevn_active_access_scope');
      localStorage.removeItem('haevn_offline_family_meta');
      saveParentPreviewLock(null);
      setViewMode('parent');
      setPreviewChildId('');
      setChildPlaybackPolicyReady(false);
      await signOut();
      setAuthView('login');
      setIsLoading(false);
    } catch (error) {
      console.error("Logout failed", error);
    }
  }, []);

  const handleAddVideo = useCallback(async (video: Video) => {
    if (!currentFamily) return;
    const currentGeneration = requireWritableFamilyContent(currentFamily);
    const operationGeneration = video.contentGeneration ?? currentGeneration;
    if (operationGeneration !== currentGeneration) {
      throw new Error('Family content was reset while this video was being prepared. Add it again if you still want to share it.');
    }
    const sourceVideoId = video.sourceVideoId || video.id;
    const uniquePart = newClientRecordId();
    const savedVideo: Video = {
      ...video,
      id: `share_${uniquePart}`,
      sourceVideoId,
      senderId: video.senderId || video.sender.id,
      recipientIds: video.recipientIds || video.recipients.map(recipient => recipient.id),
      contentGeneration: operationGeneration,
    };
    await saveVideo(currentFamily.id, savedVideo, operationGeneration);
    setVideos(current => [savedVideo, ...current.filter(item => item.id !== savedVideo.id)]);
    showLocalNotification('New Video Added!', {
      body: `"${savedVideo.title}" is now ready for your child to watch.`,
      tag: `new-video-${savedVideo.id}`,
    });
  }, [currentFamily]);

  const handleAddSubscription = useCallback(async (subscription: Subscription) => {
    if (!currentFamily) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    if (parentalControls.strictPrivacy) {
      throw new Error('Turn off Strict Privacy before adding automatic channels. Imported videos need provider playback until a clean-stream preparation workflow is available.');
    }
    const savedSubscription = { ...subscription, contentGeneration };
    await saveSubscription(currentFamily.id, savedSubscription, contentGeneration);
    setSubscriptions(current => [savedSubscription, ...current.filter(item => item.id !== savedSubscription.id)]);
    try {
      await refreshChannelSubscription(currentFamily.id, savedSubscription.id, contentGeneration);
    } catch (error) {
      console.warn('Initial subscription refresh failed', error);
      alert('The channel was saved, but its first video refresh failed. HAEVN will retry automatically, or you can use Refresh now.');
    }
  }, [currentFamily, parentalControls.strictPrivacy]);

  const handleUnsubscribe = useCallback(async (subscriptionId: string) => {
    if (!currentFamily) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    await deleteFamilySubscription(currentFamily.id, subscriptionId, contentGeneration);
  }, [currentFamily]);

  const handleRefreshSubscription = useCallback(async (subscriptionId: string) => {
    if (!currentFamily) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    if (parentalControls.strictPrivacy) {
      throw new Error('Automatic channel refresh is paused while Strict Privacy is enabled.');
    }
    return refreshChannelSubscription(currentFamily.id, subscriptionId, contentGeneration);
  }, [currentFamily, parentalControls.strictPrivacy]);

  const handleSelectVideo = useCallback((video: Video) => {
    setSelectedVideo(video);
  }, []);

  const handleClosePlayer = useCallback(() => {
    setSelectedVideo(null);
  }, []);

  const handleUpdateVideo = useCallback(async (updatedVideo: Video) => {
    if (!currentFamily || !currentUser) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    if (!isPreviewMode) {
      if (currentUser.role === 'child') {
        await persistVideoInteraction(currentFamily.id, currentUser.id, updatedVideo, contentGeneration);
      } else {
        await saveVideo(currentFamily.id, { ...updatedVideo, contentGeneration }, contentGeneration);
      }
    }
    setVideos(current => current.map(video => video.id === updatedVideo.id ? updatedVideo : video));
    if (selectedVideo && selectedVideo.id === updatedVideo.id) setSelectedVideo(updatedVideo);
  }, [currentFamily, currentUser, isPreviewMode, selectedVideo]);

  const handlePlaybackProgress = useCallback(async (update: PlaybackProgressUpdate) => {
    if (!currentFamily || currentUser?.role !== 'child') return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    const result = await persistPlaybackProgress(currentFamily.id, { ...update, contentGeneration });
    if (Number.isInteger(result.contentGeneration) && Number(result.contentGeneration) !== contentGeneration) {
      setCurrentFamily(current => current ? {
        ...current,
        contentGeneration: Number(result.contentGeneration),
      } : current);
    }
    setDailyWatchTime(result.totalUsageSeconds);
    setDailyWatchTimeByChild(current => ({
      ...current,
      [currentUser.id]: { seconds: result.totalUsageSeconds, date: result.date },
    }));
    setServerPlaybackLock({ locked: result.locked, reason: result.reason, date: result.date });
    if (result.locked) setSelectedVideo(null);
  }, [currentFamily, currentUser]);

  const handleAddWish = useCallback(async (wishText: string) => {
    if (isPreviewMode) throw new Error('Exit child preview to submit a real wish.');
    if (!effectiveUser || !currentFamily) throw new Error('Your family session is not ready.');
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    const newWish: Wish = {
      id: `wish_${newClientRecordId()}`,
      text: wishText,
      status: 'pending',
      author: effectiveUser,
      authorId: effectiveUser.id,
      timestamp: new Date().toLocaleDateString(),
      contentGeneration,
    };
    await saveWish(currentFamily.id, newWish, contentGeneration);
    setWishes(current => [newWish, ...current.filter(item => item.id !== newWish.id)]);

    if (document.visibilityState === 'hidden') {
      showLocalNotification('New Wish Request!', {
        body: `Your child wished for: "${wishText}"`,
        tag: `new-wish-${newWish.id}`,
      });
    }
  }, [effectiveUser, currentFamily, isPreviewMode]);

  const handleAiHelpRequest = useCallback((video: Video) => {
    if (!currentUser || !currentFamily) return;
    if (currentUser.role === 'child') {
      void requestAdultAiHelp(currentFamily.id, video).catch(error => {
        console.warn('Could not notify a grown-up', error);
      });
      return;
    }
    void showLocalNotification('Child preview requested help', {
      body: `The preview assistant suggested adult help for "${video.title}".`,
      tag: `ai-help-preview-${video.id}-${Date.now()}`,
    });
  }, [currentUser, currentFamily]);

  const handleFulfillWish = useCallback(async (wishId: string) => {
    if (!currentFamily) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    const wish = wishes.find(item => item.id === wishId);
    if (!wish) return;
    const fulfilledWish: Wish = { ...wish, status: 'fulfilled', contentGeneration };
    await saveWish(currentFamily.id, fulfilledWish, contentGeneration);
    setWishes(current => current.map(item => item.id === wishId ? fulfilledWish : item));

    // Acknowledge the completed update on this device.
    showLocalNotification("Wish Granted! ✨", {
      body: "A new wish has been fulfilled!",
      tag: 'wish-fulfilled'
    });
  }, [currentFamily, wishes]);

  const handleRejectWish = useCallback(async (wishId: string) => {
    if (!currentFamily) return;
    const contentGeneration = requireWritableFamilyContent(currentFamily);
    await deleteFamilyWish(currentFamily.id, wishId, contentGeneration);
    setWishes(current => current.filter(wish => wish.id !== wishId));
  }, [currentFamily]);

  const handleAddMember = useCallback(async (name: string, role: 'child' | 'parent', email?: string, relationship?: string): Promise<User | null> => {
    if (!currentFamily) return null;

    if (email && role === 'parent') {
      const result = await sendFamilyInvitation({
        familyId: currentFamily.id,
        familyName: currentFamily.name,
        email,
        relationship,
        name,
      });
      if (!result.invitationId) {
        if (result.mailtoUrl) window.location.assign(result.mailtoUrl);
        return null;
      }
      return {
        id: result.invitationId,
        name: name.trim() || email.split('@')[0],
        email: email.trim().toLowerCase(),
        avatarUrl: '/apple-touch-icon.png',
        role: 'parent',
        status: 'pending',
        relationship,
        inviteUrl: result.inviteUrl,
        inviteExpiresAt: result.expiresAt,
        inviteDeliveryStatus: result.deliveryStatus === 'backend-unavailable' ? undefined : result.deliveryStatus,
        inviteMailtoUrl: result.mailtoUrl,
      };
    } else if (role === 'child') {
      try {
        const newMember = await createChildProfile(currentFamily.id, name, relationship);
        const updatedMembers = [...currentFamily.members, newMember];
        setCurrentFamily(prev => prev ? { ...prev, members: updatedMembers } : prev);
        return newMember;
      } catch (error) {
        console.error("Error adding child:", error);
        throw error;
      }
    }
    return null;
  }, [currentFamily]);

  const handleEditMember = useCallback(async (userId: string, newName: string) => {
    if (!currentFamily) return undefined;
    return updateAdultOrChildProfile(currentFamily.id, userId, { name: newName });
  }, [currentFamily]);

  const handleRemoveMember = useCallback(async (userId: string): Promise<void> => {
    if (!currentFamily) throw new Error('No active family is available.');
    const member = currentFamily.members.find(candidate => candidate.id === userId);
    if (!member) throw new Error('That family member no longer exists.');
    await (member.role === 'child'
      ? deleteChildProfile(currentFamily.id, userId)
      : deleteAdultMember(currentFamily.id, userId));
    setCurrentFamily(current => current
      ? { ...current, members: current.members.filter(candidate => candidate.id !== userId) }
      : current);
  }, [currentFamily]);

  const handleResetData = useCallback(async () => {
    if (!currentFamily || !currentUser) return;
    if (confirm("This will permanently delete all videos, wishes, subscriptions, playback history, and usage data. Family members will remain. Continue?")) {
      const contentGeneration = await resetOwnedFamilyContent(currentFamily.id);
      setCurrentFamily(current => current ? {
        ...current,
        contentGeneration,
        contentResetInProgress: false,
      } : current);
      setVideos([]);
      setWishes([]);
      setSubscriptions([]);
      setDailyWatchTime(0);
      setDailyWatchTimeByChild({});
      setSelectedVideo(null);
      setParentalControls({
        ...getInitialData(currentUser).parentalControls,
        contentGeneration,
      });
      await clearAllMediaCache().catch(error => {
        console.warn('Family data was reset, but this device cache could not be cleared.', error);
      });
    }
  }, [currentFamily, currentUser]);

  const handleDeleteOwnedFamily = useCallback(async (confirmation: string): Promise<void> => {
    if (!currentFamily || !currentUser || currentFamily.ownerId !== currentUser.id) {
      throw new Error('Only the signed-in family owner can delete this family.');
    }

    // Do not clear local state before the server confirms the full destructive
    // workflow. A conflict or transient failure must leave the current session
    // intact so the owner can resolve it and retry.
    accountDeletionInProgressRef.current = true;
    try {
      await deleteOwnedFamily(currentFamily.id, confirmation);
    } catch (error) {
      accountDeletionInProgressRef.current = false;
      throw error;
    }

    // The server deletion is already authoritative. Local cache or sign-out
    // failures must not turn that completed deletion into a false API failure.
    try {
      await clearAllMediaCache().catch(error => {
        console.warn('The deleted account media cache could not be fully cleared.', error);
      });
      try {
        const ownedStorageKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
          .filter((key): key is string => Boolean(
            key && (key.startsWith('haevn_') || key === 'kids-curated-feed-data')
          ));
        ownedStorageKeys.forEach(key => localStorage.removeItem(key));
        sessionStorage.removeItem('haevn_pending_invite_token');
        saveParentPreviewLock(null);
      } catch (error) {
        console.warn('Some deleted account browser state could not be cleared.', error);
      }
    } finally {
      setCurrentFamily(null);
      setCurrentUser(null);
      setVideos([]);
      setSubscriptions([]);
      setWishes([]);
      setSelectedVideo(null);
      await signOut().catch(error => {
        console.warn('The already-deleted Firebase session did not sign out cleanly.', error);
      });
      accountDeletionInProgressRef.current = false;
      setAuthView('login');
      setAuthError('Your family and owner account were permanently deleted.');
    }
  }, [currentFamily, currentUser]);


  const handleFindRecommendations = useCallback(async (wishId: string) => {
    const wish = wishes.find(w => w.id === wishId);
    if (!wish) return;

    setWishes(current => current.map(item => item.id === wishId
      ? { ...item, isLoadingRecommendations: true }
      : item));
    try {
      const recommendations = await getRecommendedVideosForWish(wish.text);
      const contentGeneration = currentFamily ? requireWritableFamilyContent(currentFamily) : 0;
      const updatedWish: Wish = { ...wish, recommendations, isLoadingRecommendations: false, contentGeneration };
      if (currentFamily) await saveWish(currentFamily.id, updatedWish, contentGeneration);
      setWishes(current => current.map(item => item.id === wishId ? updatedWish : item));
    } catch (error) {
      setWishes(current => current.map(item => item.id === wishId
        ? { ...item, isLoadingRecommendations: false }
        : item));
      throw error;
    }
  }, [wishes, currentFamily]);

  const handleCloseAddVideoForm = useCallback(() => {
    setIsAddVideoOpen(false);
    setVideoFormData(undefined);
  }, []);

  const handleOpenAddVideoFormWithData = useCallback((data: { url: string; title: string }) => {
    setVideoFormData(data);
    setIsAddVideoOpen(true);
  }, []);

  const handleDeleteVideoClick = useCallback((videoId: string) => {
    setVideoToDelete(videoId);
  }, []);

  const handleConfirmDeleteVideo = useCallback(async () => {
    if (!videoToDelete || !currentFamily || deletingVideoRef.current) return;
    deletingVideoRef.current = true;
    setIsDeletingVideo(true);
    try {
      const contentGeneration = requireWritableFamilyContent(currentFamily);
      await deleteFamilyVideo(currentFamily.id, videoToDelete, contentGeneration);
      await removeCachedVideo(`${currentFamily.id}:${(effectiveUser || currentUser).id}:${contentGeneration}`, videoToDelete)
        .catch(error => console.warn('Deleted video cache cleanup failed', error));
      setVideos(current => current.filter(video => video.id !== videoToDelete));
      if (selectedVideo?.id === videoToDelete) setSelectedVideo(null);
      setVideoToDelete(null);
    } catch (error) {
      alert(error instanceof Error ? error.message : 'The video could not be deleted.');
    } finally {
      deletingVideoRef.current = false;
      setIsDeletingVideo(false);
    }
  }, [videoToDelete, selectedVideo, currentFamily, effectiveUser, currentUser]);

  const handleCancelDelete = useCallback(() => {
    setVideoToDelete(null);
  }, []);

  const { isLocked, lockReason } = useMemo(() => {
    if (effectiveUser?.role !== 'child' || !parentalControls.isEnabled) {
      return { isLocked: false, lockReason: null };
    }
    if (!isPreviewMode && serverPlaybackLock?.locked) {
      return { isLocked: true, lockReason: serverPlaybackLock.reason || 'schedule' };
    }

    const now = new Date(clockTick);
    let weekday = now.getDay() === 0 ? 'Sun' : now.getDay() === 6 ? 'Sat' : '';
    let currentTime = now.getHours() * 60 + now.getMinutes();
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: currentFamily?.timezone || 'America/Chicago',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now);
      const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
      weekday = values.weekday || weekday;
      currentTime = Number(values.hour) * 60 + Number(values.minute);
    } catch {
      // Fall back to the device clock if an invalid legacy timezone is stored.
    }
    const isWeekend = weekday === 'Sat' || weekday === 'Sun';
    const weekendExtra = (isWeekend && parentalControls.weekendExtraMinutes) ? parentalControls.weekendExtraMinutes : 0;

    // Check child-specific override
    const childOverride = parentalControls.childOverrides?.[effectiveUser.id];
    const effectiveLimitMinutes = (childOverride?.dailyTimeLimit ?? parentalControls.dailyTimeLimit)
      + (isWeekend ? childOverride?.weekendBonusMinutes ?? weekendExtra : 0);
    const effectiveSchedule = childOverride?.schedule ?? parentalControls.schedule;

    const timeLimitInSeconds = effectiveLimitMinutes * 60;
    if (effectiveDailyWatchTime >= timeLimitInSeconds) {
      return { isLocked: true, lockReason: 'timeLimit' };
    }

    const [startHour, startMinute] = effectiveSchedule.start.split(':').map(Number);
    const startTime = startHour * 60 + startMinute;
    const [endHour, endMinute] = effectiveSchedule.end.split(':').map(Number);
    const endTime = endHour * 60 + endMinute;
    const withinSchedule = startTime <= endTime
      ? currentTime >= startTime && currentTime <= endTime
      : currentTime >= startTime || currentTime <= endTime;
    if (!withinSchedule) {
      return { isLocked: true, lockReason: 'schedule' };
    }
    return { isLocked: false, lockReason: null };
  }, [effectiveUser, parentalControls, effectiveDailyWatchTime, isPreviewMode, serverPlaybackLock, clockTick, currentFamily?.timezone]);

  const isWaitingForChildPolicy = currentUser?.role === 'child' && !childPlaybackPolicyReady;

  const pendingWishesCount = useMemo(() => wishes.filter(w => w.status === 'pending').length, [wishes]);

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-brand-50 dark:bg-gray-900 gap-4">
        <div className="animate-spin rounded-full h-16 w-16 border-t-4 border-b-4 border-brand-500"></div>
        <p className="text-gray-500 dark:text-gray-400 animate-pulse">Loading HAEVN...</p>

        {/* Failsafe Button - shows after a delay via CSS animation or just always there but small */}
        <button
          onClick={() => {
            window.location.reload();
          }}
          className="mt-8 text-xs text-red-500 hover:text-red-600 underline opacity-80"
        >
          Stuck? Reload App
        </button>
      </div>
    );
  }

  if (isLoggingIn) {
    return <SkeletonLoader />;
  }

  if (!currentUser) {
    const handleChildPinLogin = async (_childUser: User, _familyId: string) => {
      // activateChildSession has already exchanged the server token. The auth
      // observer owns loading state; it may have already finished by this point.
    };
    const withAuthMessage = (content: React.ReactNode) => (
      <div className="min-h-screen">
        {authError && (
          <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-50 max-w-xl rounded-xl bg-red-600 px-4 py-3 text-sm font-semibold text-white shadow-xl">
            {authError}
          </div>
        )}
        {content}
      </div>
    );

    // Render appropriate auth view
    switch (authView) {
      case 'register':
        return withAuthMessage(
          <RegisterView
            onSuccess={() => setAuthView('login')}
            onBackToLogin={() => setAuthView('login')}
          />
        );
      case 'child-login':
        return withAuthMessage(
          <ChildLoginView
            onLoginSuccess={handleChildPinLogin}
            onBackToParentLogin={() => setAuthView('login')}
            verifyCredentials={activateChildSession}
          />
        );
      case 'login':
      default:
        return withAuthMessage(
          <LoginView
            onLoginSuccess={() => { }} // Firebase auth handles this via onAuthStateChanged
            onRegister={() => setAuthView('register')}
            onChildLogin={handleChildPinLogin}
            verifyCredentials={activateChildSession}
          />
        );
    }
  }

  return (
    <div className="app-shell bg-brand-50 dark:bg-gray-900 text-gray-800 dark:text-gray-200 flex flex-col font-sans">
      {foregroundNotification && (
        <button
          type="button"
          role="status"
          aria-label={foregroundNotification.path ? 'Open notification' : 'Dismiss notification'}
          onClick={() => {
            const path = foregroundNotification.path;
            setForegroundNotification(null);
            if (path) window.location.assign(path);
          }}
          className="fixed top-3 left-1/2 z-[70] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rounded-2xl bg-indigo-700 px-4 py-3 text-left text-white shadow-2xl"
        >
          <span className="block font-bold">{foregroundNotification.title}</span>
          {foregroundNotification.body && <span className="mt-0.5 block text-sm text-indigo-100">{foregroundNotification.body}</span>}
        </button>
      )}
      <OfflineIndicator />
      {actionError && (
        <div role="alert" className="fixed top-20 left-4 right-4 z-[65] rounded-xl bg-red-700 p-3 text-white shadow-lg">
          {actionError}
          <button type="button" onClick={() => setActionError('')} className="ml-3 underline">Dismiss</button>
        </div>
      )}
      <Header
        currentUser={currentUser}
        onSwitchProfile={handleSwitchProfile}
        onAddVideoClick={() => setIsAddVideoOpen(true)}
        currentFamily={currentFamily}
        onLogout={handleLogout}
        viewMode={viewMode}
        onSwitchToChildView={handleSwitchToChildView}
        onSwitchToParentView={handleSwitchToParentView}
        onChangePin={viewMode === 'parent' ? () => setShowPinModal('change') : undefined}
        onOpenFamilyTree={viewMode === 'parent' ? () => setIsFamilyTreeOpen(true) : undefined}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />
      <div className="flex flex-1 min-h-0 pt-20 overflow-hidden">
        <Sidebar
          userRole={effectiveRole}
          currentView={currentView}
          onViewChange={setCurrentView}
          pendingWishesCount={effectiveRole === 'parent' ? pendingWishesCount : 0}
          dailyWatchTime={effectiveDailyWatchTime}
          parentalControls={parentalControls}
        />
        <main className="flex-1 min-w-0 p-3 pb-24 sm:p-6 sm:pb-6 lg:p-8 overflow-y-auto">
          {isWaitingForChildPolicy ? (
            <LockedScreenView reason="sync" />
          ) : isLocked ? (
            <LockedScreenView reason={lockReason as 'timeLimit' | 'schedule'} />
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={currentView}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.3 }}
                className="w-full h-full"
              >
                {currentView === 'home' && (
                  <HomeView
                    videos={videos}
                    onSelectVideo={handleSelectVideo}
                    currentUser={effectiveUser || currentUser}
                    onDeleteVideo={handleDeleteVideoClick}
                    searchQuery={searchQuery}
                  />
                )}

                {currentView === 'history' && (
                  <HistoryView
                    videos={videos}
                    onSelectVideo={handleSelectVideo}
                    currentUser={effectiveUser || currentUser}
                    onDeleteVideo={handleDeleteVideoClick}
                    searchQuery={searchQuery}
                  />
                )}
                {currentView === 'subscriptions' && (
                  <SubscriptionsView
                    subscriptions={subscriptions}
                    userRole={effectiveRole}
                    onAddSubscriptionClick={() => setIsAddSubOpen(true)}
                    onUnsubscribe={handleUnsubscribe}
                    onRefreshSubscription={handleRefreshSubscription}
                  />
                )}
                {currentView === 'wishlist' && (
                  <WishlistView
                    wishes={wishes}
                    currentUser={effectiveUser || currentUser}
                    onAddWish={handleAddWish}
                    onFulfillWish={handleFulfillWish}
                    onRejectWish={handleRejectWish}
                    onFindRecommendations={handleFindRecommendations}
                    onAddRecommendedVideo={handleOpenAddVideoFormWithData}
                  />
                )}
                {currentView === 'family' && currentFamily && effectiveRole === 'parent' && (
                  <FamilyView
                    family={currentFamily}
                    currentUser={currentUser}
                    initialMemberId={selectedFamilyMemberId}
                    onInitialMemberHandled={() => setSelectedFamilyMemberId(undefined)}
                    onAddMember={handleAddMember}
                    onEditMember={handleEditMember}
                    onRemoveMember={handleRemoveMember}
                    onResetPin={(childId) => resetChildCredential(currentFamily.id, childId)}
                    onSuspendChild={(childId) => setChildSuspended(currentFamily.id, childId, true)}
                    onUnsuspendChild={(childId) => setChildSuspended(currentFamily.id, childId, false)}
                    onUpdateSharingRules={(sharingRules) => updateFamilyConfiguration(currentFamily.id, { sharingRules })}
                  />
                )}
                {currentView === 'settings' && (
                  <SettingsView
                    controls={parentalControls}
                    onUpdateControls={async (newControls) => {
                      if (!currentFamily) throw new Error('No active family is available.');
                      const contentGeneration = requireWritableFamilyContent(currentFamily);
                      await saveParentalControls(
                        currentFamily.id,
                        { ...newControls, contentGeneration },
                        contentGeneration
                      );
                      setParentalControls(newControls);
                    }}
                    family={currentFamily}
                    currentUser={effectiveUser || currentUser}
                    onAddMember={handleAddMember}
                    onEditMember={handleEditMember}
                    onRemoveMember={handleRemoveMember}
                    onResetPin={currentFamily ? (childId) => resetChildCredential(currentFamily.id, childId) : async () => ''}
                    onSuspendChild={currentFamily ? (childId) => setChildSuspended(currentFamily.id, childId, true) : async () => { }}
                    onUnsuspendChild={currentFamily ? (childId) => setChildSuspended(currentFamily.id, childId, false) : async () => { }}
                    onResetFamilyData={currentUser.role === 'parent' && currentFamily?.ownerId === currentUser.id
                      ? handleResetData
                      : undefined}
                    onDeleteFamily={currentUser.role === 'parent' && currentFamily?.ownerId === currentUser.id
                      ? handleDeleteOwnedFamily
                      : undefined}
                    onEnableNotifications={isPreviewMode
                      ? async () => ({ status: 'unsupported', reason: 'Exit child preview before registering this device.' })
                      : () => registerForPushNotifications()}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          )}
        </main>
      </div>

      {isAddVideoOpen && currentUser.role === 'parent' && viewMode === 'parent' && currentFamily && (
        <AddVideoForm
          onAddVideo={handleAddVideo}
          onClose={handleCloseAddVideoForm}
          initialData={videoFormData}
          currentUser={currentUser}
          familyMembers={currentFamily.members}
          sharingRules={currentFamily.sharingRules}
          ownerId={currentFamily.ownerId}
          strictPrivacy={parentalControls.strictPrivacy}
          familyId={currentFamily.id}
          contentGeneration={familyContentGeneration(currentFamily)}
        />
      )}

      {isAddSubOpen && currentUser.role === 'parent' && viewMode === 'parent' && (
        <AddSubscriptionForm
          onAddSubscription={handleAddSubscription}
          onClose={() => setIsAddSubOpen(false)}
        />
      )}

      {selectedVideo && !isLocked && !isWaitingForChildPolicy && (
        <VideoPlayerView
          key={`${currentFamily?.id}:${(effectiveUser || currentUser).id}:${currentFamily ? familyContentGeneration(currentFamily) : 0}:${selectedVideo.id}`}
          video={selectedVideo}
          onClose={handleClosePlayer}
          onUpdateVideo={handleUpdateVideo}
          onPlaybackProgress={handlePlaybackProgress}
          onAiHelpRequest={handleAiHelpRequest}
          currentUser={effectiveUser || currentUser}
          onDeleteVideo={handleDeleteVideoClick}
          parentalControls={parentalControls}
          isPreviewMode={isPreviewMode}
          cacheScope={`${currentFamily?.id || 'no-family'}:${(effectiveUser || currentUser).id}:${currentFamily ? familyContentGeneration(currentFamily) : 0}`}
          contentGeneration={currentFamily ? familyContentGeneration(currentFamily) : 0}
        />
      )}

      {videoToDelete && (
        <div className="fixed inset-0 bg-black/60 z-50 flex justify-center items-center p-4 animate-fade-in backdrop-blur-sm">
          <div className="glass-panel p-6 rounded-2xl shadow-2xl w-full max-w-sm text-center">
            <TrashIcon className="w-12 h-12 mx-auto text-red-500 mb-4" />
            <h2 className="text-2xl font-bold text-gray-800 dark:text-white mb-2">Are you sure?</h2>
            <p className="text-gray-600 dark:text-gray-400 mb-6">This will permanently delete the video. This action cannot be undone.</p>
            <div className="flex space-x-4">
              <button onClick={handleCancelDelete} disabled={isDeletingVideo} className="flex-1 p-3 bg-gray-200 dark:bg-gray-600 text-gray-800 dark:text-white font-semibold rounded-xl hover:bg-gray-300 dark:hover:bg-gray-500 transition disabled:opacity-50" title="Cancel">Cancel</button>
              <button onClick={handleConfirmDeleteVideo} disabled={isDeletingVideo} className="flex-1 p-3 bg-red-600 text-white font-bold rounded-xl hover:bg-red-700 transition disabled:opacity-50" title="Confirm deletion">{isDeletingVideo ? 'Deleting…' : 'Delete Video'}</button>
            </div>
          </div>
        </div>
      )}

      {/* Parent PIN Modal */}
      {showPinModal && (
        <ParentPinModal
          mode={showPinModal}
          onSuccess={handlePinSuccess}
          onCancel={handlePinCancel}
          title={showPinModal === 'setup' ? 'Set Your Parent PIN' : showPinModal === 'verify' ? 'Enter PIN to Exit Child View' : 'Change Parent PIN'}
        />
      )}

      {/* Child View Mode Banner */}
      {viewMode === 'child' && currentUser?.role === 'parent' && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 rounded-full bg-purple-600 p-1.5 shadow-lg">
          <label htmlFor="preview-child" className="sr-only">Child being previewed</label>
          <select
            id="preview-child"
            value={previewChild?.id || ''}
            onChange={event => {
              const childId = event.target.value;
              setPreviewChildId(childId);
              if (currentFamily) saveParentPreviewLock({ familyId: currentFamily.id, childId });
            }}
            className="max-w-36 rounded-full bg-white px-3 py-2 text-sm font-semibold text-purple-800"
          >
            {currentFamily?.members.filter(member => member.role === 'child' && !member.suspended).map(member => (
              <option key={member.id} value={member.id}>{member.name}</option>
            ))}
          </select>
          <button
            onClick={handleSwitchToParentView}
            className="flex items-center gap-2 px-4 py-2 text-white font-bold rounded-full hover:bg-purple-700 transition-all"
          >
            👁️ Preview — Exit
          </button>
        </div>
      )}

      {/* Family Tree Modal Overlay */}
      {isFamilyTreeOpen && viewMode === 'parent' && currentFamily && currentUser && (
        <React.Suspense fallback={(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950 text-white">
            Loading family tree…
          </div>
        )}>
          <FamilyTreeView
            family={currentFamily}
            currentUser={currentUser}
            onClose={() => setIsFamilyTreeOpen(false)}
            onSelectMember={(member) => {
              setSelectedFamilyMemberId(member.id);
              setIsFamilyTreeOpen(false);
              setCurrentView('family');
            }}
          />
        </React.Suspense>
      )}
    </div>
  );
};

export default App;
