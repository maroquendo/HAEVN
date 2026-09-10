import type { AppData, Family, ParentalControls, User, Video, Wish, Subscription } from '../../types';
import { ReactionType } from '../../types';
import getInitialData from '../../utils/data';

export const parent: User = { id: 'parent-owner', name: 'Alex Parent', role: 'parent', status: 'active', avatarUrl: '/apple-touch-icon.png', email: 'parent@example.test' };
export const child: User = { id: 'child-jamie', name: 'Jamie', role: 'child', status: 'active', avatarUrl: '/apple-touch-icon.png' };
const sibling: User = { ...child, id: 'child-robin', name: 'Robin' };
const guest: User = { ...parent, id: 'parent-guest', name: 'Pat Guest', email: 'guest@example.test' };
let family: Family = { id: 'fixture-family', name: 'Test Family', ownerId: parent.id, members: [parent, guest, child, sibling], avatarUrl: parent.avatarUrl, schemaVersion: 2, contentGeneration: 0, sharingRules: { [guest.id]: [child.id] } };
const lesson: Video = {
  id: 'share-lesson', sourceVideoId: 'dQw4w9WgXcQ', title: 'Our Science Lesson', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  summary: 'Explore planets together.', sender: parent, senderId: parent.id, recipients: [child], recipientIds: [child.id],
  status: 'unseen', watchDuration: 0, totalDuration: 10, platform: 'youtube', playbackMode: 'local',
  mediaReference: 'fixture-family/fixture-video.mp4', contentGeneration: 0,
  comments: [{ id: 'note-one', author: parent, text: 'Private adult note', timestamp: '10:00' }],
  reactions: { [ReactionType.LOVE]: 0, [ReactionType.DISLIKE]: 0 },
};
let data: AppData = { ...getInitialData(), videos: [lesson, { ...lesson, id: 'share-sibling', title: 'Robin Only Lesson', recipients: [sibling], recipientIds: [sibling.id] }], parentalControls: { ...getInitialData().parentalControls, strictPrivacy: true } };
let active: User | null = new URL(location.href).searchParams.get('role') === 'parent' ? parent
  : new URL(location.href).searchParams.get('role') === 'child' ? child : null;
const authListeners = new Set<(user: unknown) => void>();
const familyListeners = new Set<(family: Family) => void>();
const dataListeners = new Set<() => void>();
const identity = () => active ? { uid: active.id, email: active.email, displayName: active.name, getIdToken: async () => 'fixture-token' } : null;
export const auth = { currentUser: identity() };
export const db = {};
export const getAppCheckToken = async () => null;
const emit = () => { familyListeners.forEach(fn => fn({ ...family, members: [...family.members] })); dataListeners.forEach(fn => fn()); };
const setUser = (user: User | null) => { active = user; auth.currentUser = identity(); authListeners.forEach(fn => fn(auth.currentUser)); };
export const onAuthStateChanged = (_auth: unknown, fn: (user: unknown) => void) => {
  authListeners.add(fn); queueMicrotask(() => { if (authListeners.has(fn)) fn(auth.currentUser); });
  return () => authListeners.delete(fn);
};
export const signOut = async () => setUser(null);
export const signInWithEmail = async (email: string, password: string) => {
  if (email !== parent.email || password !== 'test-password') throw new Error('Invalid email or password. Please try again.');
  setUser(parent);
};
export const signInWithGoogle = async () => setUser(parent);
export const sendPasswordReset = async () => true;
export const getAuthAvailability = async () => ({ google: true, passwordReset: true, emailVerification: true });
export const completePasswordReset = async () => undefined;
export const sendVerificationEmail = async () => undefined;
export const validatePassword = (password: string) => ({ valid: password.length >= 8, error: 'Password must be at least 8 characters long.' });
export const registerWithEmail = async () => setUser(parent);
export const getAuthenticatedSession = async () => active ? { familyId: family.id, family, member: active, role: active.role } : null;
export const bootstrapParentFamily = async () => family;
export const activateChildSession = async ({ firstName, pin }: { firstName: string; pin: string }) => {
  if (firstName.trim().toLowerCase() !== child.name.toLowerCase() || pin !== '123456') return null;
  setUser(child); return { user: child, familyId: family.id };
};
export const parentPinIsConfigured = async () => true;
export const configureParentPin = async () => undefined;
export const checkParentPin = async (_id: string, pin: string) => pin === '4321';
export const subscribeToNormalizedFamily = (_id: string, fn: (family: Family) => void) => { familyListeners.add(fn); queueMicrotask(() => fn(family)); return () => familyListeners.delete(fn); };
export const subscribeToNormalizedData = (_family: Family, user: User, fn: (data: AppData) => void) => {
  const publish = () => fn({ ...data, videos: user.role === 'child' ? data.videos.filter(video => video.recipientIds?.includes(user.id)).map(video => ({ ...video, comments: [] })) : data.videos });
  dataListeners.add(publish); queueMicrotask(publish); return () => dataListeners.delete(publish);
};
export const updateFamilyConfiguration = async (_id: string, updates: Partial<Family>) => { family = { ...family, ...updates }; emit(); };
export const saveVideo = async (_id: string, video: Video) => { data.videos = [video, ...data.videos.filter(item => item.id !== video.id)]; emit(); };
export const saveWish = async (_id: string, wish: Wish) => { data.wishes = [wish, ...data.wishes.filter(item => item.id !== wish.id)]; emit(); };
export const saveSubscription = async (_id: string, subscription: Subscription) => { data.subscriptions = [subscription, ...data.subscriptions.filter(item => item.id !== subscription.id)]; emit(); };
export const saveParentalControls = async (_id: string, controls: ParentalControls) => { data.parentalControls = controls; emit(); };
export const createChildProfile = async (_id: string, name: string, relationship?: string) => {
  const member = { ...child, id: 'child-' + crypto.randomUUID(), name, relationship };
  family = { ...family, members: [...family.members, member] }; emit(); return { ...member, joinPin: '654321' };
};
export const updateAdultOrChildProfile = async (_id: string, id: string, patch: Partial<User>) => { family = { ...family, members: family.members.map(member => member.id === id ? { ...member, ...patch } : member) }; emit(); return { updated: true, pin: '654321' }; };
export const deleteChildProfile = async (_id: string, id: string) => { family = { ...family, members: family.members.filter(member => member.id !== id) }; emit(); };
export const deleteAdultMember = deleteChildProfile;
export const resetChildCredential = async () => '654321';
export const setChildSuspended = async (_id: string, id: string, suspended: boolean) => updateAdultOrChildProfile(_id, id, { suspended });
export const deleteFamilyVideo = async (_id: string, id: string) => { data.videos = data.videos.filter(video => video.id !== id); emit(); };
export const deleteFamilyWish = async (_id: string, id: string) => { data.wishes = data.wishes.filter(wish => wish.id !== id); emit(); };
export const deleteFamilySubscription = async (_id: string, id: string) => { data.subscriptions = data.subscriptions.filter(subscription => subscription.id !== id); emit(); };
export const resetOwnedFamilyContent = async () => { data = getInitialData(); family = { ...family, contentGeneration: 1 }; emit(); return 1; };
export const deleteOwnedFamily = async () => setUser(null);
export const getPlaybackStatus = async () => ({ totalUsageSeconds: 0, date: new Date().toISOString().slice(0,10), locked: false, reason: null, contentGeneration: 0 });
export const persistPlaybackProgress = getPlaybackStatus;
export const flushPendingPlaybackProgress = async () => 0;
export const persistVideoInteraction = async (_id: string, _childId: string, video: Video) => saveVideo(_id, video);
export const requestAdultAiHelp = async () => undefined;
export const listenForForegroundPush = async () => () => undefined;
export const registerForPushNotifications = async () => ({ status: 'unsupported', reason: 'Use Add to Home Screen for iPad notifications.' });
export const unregisterPushNotifications = async () => undefined;
export const showLocalNotification = async () => undefined;
export const trustedNotificationPath = () => null;
