import React, { useEffect, useRef, useState } from 'react';
import { ParentalControls, Family, User } from '../types';
import { InfoIcon, CogIcon, CloseIcon, UserIcon, TrashIcon, KeyIcon, EditIcon, CheckIcon } from './icons';
import { getCacheStorageStats, clearAllMediaCache, CacheStats, MAX_CACHE_BYTES } from '../services/mediaCacheService';
import type { PushRegistrationResult } from '../services/notificationService';
import { getPublicAppBaseUrl } from '../services/appUrl';

type SettingsTab = 'general' | 'about' | 'admin';

interface SettingsViewProps {
    controls: ParentalControls;
    onUpdateControls: (newControls: ParentalControls) => void | Promise<void>;
    family: Family | null;
    currentUser: User;
    onAddMember: (name: string, role: 'child' | 'parent', email?: string, relationship?: string) => Promise<User | null>;
    onEditMember: (userId: string, newName: string) => Promise<{ updated: boolean; pin?: string } | undefined>;
    onRemoveMember: (userId: string) => Promise<void>;
    onResetPin: (childId: string) => Promise<string>;
    onSuspendChild: (childId: string) => Promise<void>;
    onUnsuspendChild: (childId: string) => Promise<void>;
    onResetFamilyData?: () => Promise<void>;
    onDeleteFamily?: (confirmation: string) => Promise<void>;
    onEnableNotifications?: () => Promise<PushRegistrationResult>;
}

// --- Modal Component ---
const Modal: React.FC<{ children: React.ReactNode; onClose: () => void; title: string; closeDisabled?: boolean }> = ({ children, onClose, title, closeDisabled = false }) => (
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex justify-center items-center p-4 animate-fade-in">
        <div className="bg-white/90 dark:bg-gray-900/90 backdrop-blur-lg ring-1 ring-black/10 dark:ring-white/10 p-6 rounded-2xl shadow-2xl w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain relative">
            <button
                onClick={onClose}
                disabled={closeDisabled}
                className="absolute top-4 right-4 text-gray-500 hover:text-gray-900 dark:hover:text-white transition-colors rounded-full p-1 bg-white/50 dark:bg-black/50 disabled:cursor-not-allowed disabled:opacity-40"
                title="Close dialog"
            >
                <CloseIcon />
            </button>
            <h3 className="text-xl font-bold mb-4 text-gray-800 dark:text-white">{title}</h3>
            {children}
        </div>
    </div>
);

const SettingsView: React.FC<SettingsViewProps> = ({
    controls,
    onUpdateControls,
    family,
    currentUser,
    onAddMember,
    onEditMember,
    onRemoveMember,
    onResetPin,
    onSuspendChild,
    onUnsuspendChild,
    onResetFamilyData,
    onDeleteFamily,
    onEnableNotifications
}) => {
    const [localControls, setLocalControlsState] = useState<ParentalControls>(controls);
    const controlsDirtyRef = useRef(false);
    const controlsSourceRef = useRef({ familyId: family?.id, familyGeneration: family?.contentGeneration, controls });
    const processedControlsRef = useRef(controls);
    const controlsPendingRef = useRef(false);
    const [controlsConflict, setControlsConflict] = useState(false);
    const [saved, setSaved] = useState(false);
    const [isSavingControls, setIsSavingControls] = useState(false);
    const [controlsError, setControlsError] = useState('');
    const [notificationPermission, setNotificationPermission] = useState<NotificationPermission>('default');
    const [notificationDelivery, setNotificationDelivery] = useState<'idle' | 'enabling' | 'registered' | 'local-only' | 'error'>('idle');
    const [notificationMessage, setNotificationMessage] = useState('');
    const [activeTab, setActiveTab] = useState<SettingsTab>('general');
    const [selectedChildId, setSelectedChildId] = useState<string>('all');
    const [cacheStats, setCacheStats] = useState<CacheStats>({ totalBytes: 0, totalVideos: 0, formattedSize: '0 MB', usagePercent: 0 });
    const [isClearingCache, setIsClearingCache] = useState(false);
    const cachePendingRef = useRef(false);
    const [cacheMessage, setCacheMessage] = useState('');
    const [cacheError, setCacheError] = useState('');
    const notificationPendingRef = useRef(false);

    // Admin State
    const [showAddMemberModal, setShowAddMemberModal] = useState(false);
    const [newMemberName, setNewMemberName] = useState('');
    const [newMemberEmail, setNewMemberEmail] = useState('');
    const [newMemberRelationship, setNewMemberRelationship] = useState('');
    const [addMemberType, setAddMemberType] = useState<'child' | 'parent'>('child');
    const [newlyAddedChild, setNewlyAddedChild] = useState<User | null>(null);
    const [newlyInvitedAdult, setNewlyInvitedAdult] = useState<User | null>(null);
    const addMemberPendingRef = useRef(false);
    const [isAddingMember, setIsAddingMember] = useState(false);
    const [addMemberError, setAddMemberError] = useState('');
    const [showDeleteFamilyModal, setShowDeleteFamilyModal] = useState(false);
    const [deleteConfirmation, setDeleteConfirmation] = useState('');
    const [isDeletingFamily, setIsDeletingFamily] = useState(false);
    const deletePendingRef = useRef(false);
    const [deleteFamilyError, setDeleteFamilyError] = useState('');
    const [memberAction, setMemberAction] = useState<{
        memberId: string;
        type: 'rename' | 'pin' | 'status' | 'remove';
        label: string;
    } | null>(null);
    const [memberActionError, setMemberActionError] = useState('');
    const memberActionPendingRef = useRef(false);
    const [isResettingFamily, setIsResettingFamily] = useState(false);
    const [resetFamilyError, setResetFamilyError] = useState('');
    const resetPendingRef = useRef(false);
    const [copyingTarget, setCopyingTarget] = useState<'child' | 'invite' | null>(null);
    const [clipboardFeedback, setClipboardFeedback] = useState<{
        target: 'child' | 'invite';
        status: 'success' | 'error';
        message: string;
        text: string;
    } | null>(null);

    // Permission check for Admin Tab
    const isAdmin = currentUser.role === 'parent' && family?.ownerId === currentUser.id;
    const controlsUnavailable = !family || family.deletionPending === true || family.contentResetInProgress === true
        || (localControls.contentGeneration ?? 0) !== (family.contentGeneration ?? 0);
    const cacheScope = family ? `${family.id}:${currentUser.id}:${family.contentGeneration ?? 0}` : undefined;
    const setLocalControls: React.Dispatch<React.SetStateAction<ParentalControls>> = update => {
        if (controlsPendingRef.current || controlsUnavailable) return;
        controlsDirtyRef.current = true;
        setSaved(false);
        setControlsError('');
        setLocalControlsState(update);
    };

    const reloadControls = () => {
        controlsDirtyRef.current = false;
        controlsSourceRef.current = { familyId: family?.id, familyGeneration: family?.contentGeneration, controls };
        processedControlsRef.current = controls;
        setLocalControlsState(controls);
        setControlsConflict(false);
        setControlsError('');
        setSaved(false);
    };

    const handleDeleteFamily = async () => {
        if (!isAdmin || !family || !onDeleteFamily || deletePendingRef.current
            || (deleteConfirmation !== family.name && deleteConfirmation !== 'DELETE')) return;
        deletePendingRef.current = true;
        setIsDeletingFamily(true);
        setDeleteFamilyError('');
        try {
            await onDeleteFamily(deleteConfirmation);
        } catch (error) {
            setDeleteFamilyError(error instanceof Error
                ? error.message
                : 'The family and account could not be deleted. No success was recorded; retry or contact support.');
            setIsDeletingFamily(false);
            deletePendingRef.current = false;
        }
    };

    useEffect(() => {
        const previous = controlsSourceRef.current;
        if (previous.familyId !== family?.id || previous.familyGeneration !== family?.contentGeneration
            || previous.controls.contentGeneration !== controls.contentGeneration) {
            reloadControls();
            return;
        }
        if (controlsPendingRef.current) return;
        // Revisit snapshots received during a pending save once it settles.
        // A render without a new snapshot must not roll a successful local save
        // back to its pre-save props while Firestore acknowledgement arrives.
        if (processedControlsRef.current === controls) return;
        processedControlsRef.current = controls;
        if (!controlsDirtyRef.current) {
            if (JSON.stringify(previous.controls) !== JSON.stringify(controls)) setSaved(false);
            controlsSourceRef.current = { familyId: family?.id, familyGeneration: family?.contentGeneration, controls };
            setLocalControlsState(controls);
            setControlsConflict(false);
        } else if (JSON.stringify(previous.controls) !== JSON.stringify(controls)) {
            setControlsConflict(true);
        }
    }, [controls, family?.id, family?.contentGeneration, isSavingControls]);

    useEffect(() => {
        if (selectedChildId !== 'all' && !family?.members.some(member => member.id === selectedChildId && member.role === 'child')) {
            setSelectedChildId('all');
        }
        if (!isAdmin && activeTab === 'admin') setActiveTab('general');
    }, [family?.members, selectedChildId, isAdmin, activeTab]);

    useEffect(() => {
        if ('Notification' in window) {
            setNotificationPermission(Notification.permission);
        }
        void loadCacheStats();
    }, [cacheScope]);

    const loadCacheStats = async () => {
        try {
            // The action clears the whole device cache, including child-preview
            // downloads, so the meter must count every authorization scope too.
            const stats = await getCacheStorageStats();
            setCacheStats(stats);
        } catch (e) {
            console.warn('Failed to load cache stats:', e);
        }
    };

    const handleClearCache = async () => {
        if (cachePendingRef.current) return;
        cachePendingRef.current = true;
        setIsClearingCache(true);
        setCacheMessage('');
        setCacheError('');
        try {
            await clearAllMediaCache();
            await loadCacheStats();
            setCacheMessage('Offline video cache cleared.');
        } catch (error) {
            setCacheError(error instanceof Error ? error.message : 'The offline cache could not be cleared. Please try again.');
        } finally {
            cachePendingRef.current = false;
            setIsClearingCache(false);
        }
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const { name, value, checked } = e.target;
        if (name === 'isEnabled') {
            setLocalControls(prev => ({ ...prev, isEnabled: checked }));
        } else if (name === 'strictPrivacy') {
            setLocalControls(prev => ({ ...prev, strictPrivacy: checked }));
        } else if (name === 'dailyTimeLimit') {
            setLocalControls(prev => ({ ...prev, dailyTimeLimit: Number(value) }));
        }
    };

    const handleSaveChanges = async () => {
        if (controlsPendingRef.current || controlsConflict || controlsUnavailable) return;
        const validTime = (time: unknown) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
        const schedules = [localControls.schedule, ...Object.values(localControls.childOverrides || {}).map(override => override.schedule).filter(Boolean)];
        if (schedules.some(schedule => !validTime(schedule?.start) || !validTime(schedule?.end))) {
            setControlsError('Choose a valid start and end time before saving.');
            return;
        }
        controlsPendingRef.current = true;
        setIsSavingControls(true);
        setControlsError('');
        try {
            await onUpdateControls(localControls);
            controlsDirtyRef.current = false;
            controlsSourceRef.current = { familyId: family?.id, familyGeneration: family?.contentGeneration, controls: localControls };
            setSaved(true);
        } catch (error) {
            setControlsError(error instanceof Error ? error.message : 'Parental controls could not be saved.');
        } finally {
            controlsPendingRef.current = false;
            setIsSavingControls(false);
        }
    };

    const handleEnableNotifications = async () => {
        if (notificationPendingRef.current) return;
        notificationPendingRef.current = true;
        setNotificationDelivery('enabling');
        setNotificationMessage('');

        try {
            if (onEnableNotifications) {
                const result = await onEnableNotifications();
                if ('Notification' in window) setNotificationPermission(Notification.permission);

                if (result.status === 'registered') {
                    setNotificationPermission('granted');
                    setNotificationDelivery('registered');
                    setNotificationMessage('Push notifications are enabled for this device.');
                } else if (result.status === 'local-only') {
                    setNotificationDelivery('local-only');
                    setNotificationMessage(result.reason || 'Only notifications created on this device are currently available.');
                } else {
                    setNotificationDelivery('error');
                    setNotificationMessage(result.reason || 'Notifications could not be enabled on this device.');
                }
                return;
            }

            if (!('Notification' in window)) {
                setNotificationDelivery('error');
                setNotificationMessage('This browser does not support notifications.');
                return;
            }

            const permission = Notification.permission === 'default'
                ? await Notification.requestPermission()
                : Notification.permission;
            setNotificationPermission(permission);
            if (permission === 'granted') {
                setNotificationDelivery('local-only');
                setNotificationMessage('Browser permission is enabled. Connect push delivery to receive updates from other devices.');
            } else {
                setNotificationDelivery('error');
                setNotificationMessage('Notification permission was not granted.');
            }
        } catch (error) {
            console.error('Failed to enable notifications:', error);
            setNotificationDelivery('error');
            setNotificationMessage(error instanceof Error ? error.message : 'Notifications could not be enabled.');
        } finally {
            notificationPendingRef.current = false;
        }
    };

    const handleAddMemberSubmit = async () => {
        if (addMemberPendingRef.current) return;
        if (addMemberType === 'child' && !newMemberName.trim()) return;
        if (addMemberType === 'parent' && !newMemberEmail.trim()) return;

        addMemberPendingRef.current = true;
        setIsAddingMember(true);
        setAddMemberError('');

        try {
            const member = await onAddMember(
                addMemberType === 'child' ? newMemberName.trim() : (newMemberName.trim() || newMemberEmail.split('@')[0]),
                addMemberType,
                addMemberType === 'parent' ? newMemberEmail.trim().toLowerCase() : undefined,
                newMemberRelationship || undefined
            );

            if (!member) {
                throw new Error('The family member could not be created. Please try again.');
            }

            if (addMemberType === 'child') {
                setClipboardFeedback(null);
                setNewlyAddedChild(member);
                setShowAddMemberModal(false);
            } else {
                setClipboardFeedback(null);
                setNewlyInvitedAdult(member);
                setShowAddMemberModal(false);
            }
            setNewMemberName('');
            setNewMemberEmail('');
            setNewMemberRelationship('');
        } catch (error) {
            console.error("Failed to add member:", error);
            setAddMemberError(error instanceof Error ? error.message : 'Failed to add member. Please try again.');
        } finally {
            addMemberPendingRef.current = false;
            setIsAddingMember(false);
        }
    };

    const copyText = async (target: 'child' | 'invite', text: string, successMessage: string) => {
        setCopyingTarget(target);
        setClipboardFeedback(null);
        try {
            if (!navigator.clipboard?.writeText) {
                throw new Error('Clipboard access is unavailable.');
            }
            await navigator.clipboard.writeText(text);
            setClipboardFeedback({ target, status: 'success', message: successMessage, text });
        } catch (error) {
            console.warn('Clipboard copy failed:', error);
            setClipboardFeedback({
                target,
                status: 'error',
                message: 'Automatic copy failed. Select and copy the text below manually.',
                text,
            });
        } finally {
            setCopyingTarget(null);
        }
    };

    const handleCopyCredentials = async (name: string, pin: string) => {
        const details = `HAEVN child login\nName: ${name}\nPIN: ${pin}\nOpen: ${getPublicAppBaseUrl()}`;
        await copyText('child', details, 'Child name and PIN copied.');
    };

    const runMemberAction = async (
        member: User,
        type: 'rename' | 'pin' | 'status' | 'remove',
        label: string,
        mutation: () => Promise<void>,
    ) => {
        if (memberActionPendingRef.current || !isAdmin || family?.deletionPending) return;
        memberActionPendingRef.current = true;
        setMemberAction({ memberId: member.id, type, label });
        setMemberActionError('');
        try {
            await mutation();
        } catch (error) {
            const message = error instanceof Error ? error.message : `The ${label.toLowerCase()} operation failed.`;
            setMemberActionError(`${member.name}: ${message}`);
        } finally {
            memberActionPendingRef.current = false;
            setMemberAction(null);
        }
    };

    const handleRenameMember = async (member: User) => {
        const newName = prompt('New Name:', member.name)?.trim();
        if (!newName) return;
        await runMemberAction(member, 'rename', 'Renaming', async () => {
            const result = await onEditMember(member.id, newName);
            if (!result?.updated) throw new Error('The name could not be saved. Please try again.');
            if (member.role === 'child' && result?.pin) {
                setClipboardFeedback(null);
                setNewlyAddedChild({ ...member, name: newName, joinPin: result.pin });
            }
        });
    };

    const handleResetMemberPin = async (member: User) => {
        if (member.role !== 'child' || !confirm('Regenerate login PIN?')) return;
        await runMemberAction(member, 'pin', 'Resetting PIN for', async () => {
            const pin = await onResetPin(member.id);
            setClipboardFeedback(null);
            setNewlyAddedChild({ ...member, joinPin: pin });
        });
    };

    const handleToggleMemberStatus = async (member: User) => {
        if (member.role !== 'child') return;
        await runMemberAction(member, 'status', member.suspended ? 'Unsuspending' : 'Suspending', async () => {
            if (member.suspended) await onUnsuspendChild(member.id);
            else await onSuspendChild(member.id);
        });
    };

    const handleRemoveMember = async (member: User) => {
        if (!confirm(`Remove ${member.name} permanently?`)) return;
        await runMemberAction(member, 'remove', 'Removing', () => onRemoveMember(member.id));
    };

    const handleResetFamilyData = async () => {
        if (!onResetFamilyData || resetPendingRef.current || !isAdmin) return;
        resetPendingRef.current = true;
        setIsResettingFamily(true);
        setResetFamilyError('');
        try {
            await onResetFamilyData();
        } catch (error) {
            setResetFamilyError(error instanceof Error ? error.message : 'Family data could not be reset.');
        } finally {
            resetPendingRef.current = false;
            setIsResettingFamily(false);
        }
    };


    const TabButton: React.FC<{ tab: SettingsTab, label: string, icon: React.FC<{ className?: string }> }> = ({ tab, label, icon: Icon }) => (
        <button
            onClick={() => setActiveTab(tab)}
            title={`Switch to ${label} settings`}
            className={`flex items-center space-x-2 px-4 py-2 text-sm font-medium rounded-md transition-colors ${activeTab === tab
                ? 'bg-indigo-100 text-indigo-700 dark:bg-gray-700 dark:text-indigo-400'
                : 'text-gray-500 hover:text-gray-700 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800'
                }`}
        >
            <Icon className="w-5 h-5" />
            <span>{label}</span>
        </button>
    );

    if (!family) return <p role="status" className="p-6 text-gray-600 dark:text-gray-300">Family settings are loading. Please try again when your family is connected.</p>;

    return (
        <div className="max-w-5xl mx-auto p-4 md:p-8">
            <div className="flex flex-col md:flex-row md:items-center justify-between mb-8 gap-4">
                <div>
                    <h2 className="text-3xl font-extrabold text-transparent bg-clip-text bg-gradient-to-r from-gray-900 to-gray-600 dark:from-white dark:to-gray-400">
                        Settings
                    </h2>
                    <p className="text-gray-500 dark:text-gray-400 mt-1">Manage preferences and security.</p>
                </div>
            </div>

            <div className="mb-8 border-b border-gray-200 dark:border-gray-700 overflow-x-auto">
                <div className="flex space-x-2 pb-1">
                    <TabButton tab="general" label="General" icon={CogIcon} />
                    {isAdmin && <TabButton tab="admin" label="Admin Manager" icon={KeyIcon} />}
                    <TabButton tab="about" label="About" icon={InfoIcon} />
                </div>
            </div>

            {family.deletionPending && (
                <div role="status" className="mb-6 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-semibold text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300">
                    This family is quarantined for permanent deletion. Retry the deletion below; other family changes are disabled.
                </div>
            )}

            {/* === ADMIN TAB === */}
            {activeTab === 'admin' && isAdmin && (
                <div className="animate-fade-in space-y-6">
                    <div className="glass-panel p-6 rounded-3xl shadow-lg border border-white/20">
                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-6 gap-4">
                            <div>
                                <h3 className="text-xl font-bold flex items-center gap-2">Family Members</h3>
                                <p className="text-sm text-gray-500">Manage credentials and access for {family.name}.</p>
                            </div>
                            <button
                                onClick={() => {
                                    setAddMemberError('');
                                    setShowAddMemberModal(true);
                                }}
                                disabled={family.deletionPending}
                                className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-xl font-bold text-sm shadow-lg shadow-indigo-500/20 transition-all flex items-center gap-2"
                            >
                                <UserIcon className="w-4 h-4" /> Add Member
                            </button>
                        </div>

                        <div className="overflow-x-auto">
                            {memberAction && (
                                <p role="status" className="mb-3 rounded-lg bg-indigo-50 p-2 text-sm font-semibold text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-300">
                                    {memberAction.label} {family.members.find(member => member.id === memberAction.memberId)?.name || 'family member'}…
                                </p>
                            )}
                            {memberActionError && (
                                <p role="alert" className="mb-3 rounded-lg bg-red-50 p-2 text-sm font-semibold text-red-700 dark:bg-red-900/20 dark:text-red-300">
                                    {memberActionError}
                                </p>
                            )}
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="border-b border-gray-200 dark:border-gray-700 text-xs uppercase tracking-wider text-gray-500">
                                        <th className="py-3 px-4">Member</th>
                                        <th className="py-3 px-4">Role</th>
                                        <th className="py-3 px-4">Status</th>
                                        <th className="py-3 px-4">Access Info</th>
                                        <th className="py-3 px-4 text-right">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="text-sm">
                                    {family.members.map(member => (
                                        <tr key={member.id} className="border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">
                                            <td className="py-3 px-4">
                                                <div className="flex items-center gap-3">
                                                    <img src={member.avatarUrl} className="w-8 h-8 rounded-full bg-gray-200" alt="" />
                                                    <span className="font-semibold">{member.name}</span>
                                                </div>
                                            </td>
                                            <td className="py-3 px-4 capitalize text-gray-600 dark:text-gray-300">
                                                {member.role === 'parent' && member.id === family.ownerId ? (
                                                    <span className="bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300 px-2 py-0.5 rounded text-xs font-bold">Owner</span>
                                                ) : member.role}
                                                {member.relationship && (
                                                    <span className="block text-xs text-gray-500 dark:text-gray-400 mt-1">({member.relationship})</span>
                                                )}
                                            </td>
                                            <td className="py-3 px-4">
                                                {member.suspended ? (
                                                    <span className="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300 px-2 py-0.5 rounded text-xs font-bold">Suspended</span>
                                                ) : member.status === 'pending' ? (
                                                    <span className="bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300 px-2 py-0.5 rounded text-xs font-bold">Pending</span>
                                                ) : (
                                                    <span className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300 px-2 py-0.5 rounded text-xs font-bold">Active</span>
                                                )}
                                            </td>
                                            <td className="py-3 px-4 font-mono text-gray-500 dark:text-gray-400">
                                                {member.role === 'child' ? (
                                                    <span className="font-sans text-xs">Stored securely</span>
                                                ) : (
                                                    <span className="truncate max-w-[150px] inline-block" title={member.email}>{member.email || '---'}</span>
                                                )}
                                            </td>
                                            <td className="py-3 px-4 flex justify-end gap-2">
                                                {!family.deletionPending && member.id !== currentUser.id && (
                                                    <>
                                                        <button
                                                            onClick={() => void handleRenameMember(member)}
                                                            disabled={Boolean(memberAction)}
                                                            className="p-1.5 rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-500 hover:text-indigo-600 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                                                            title={memberAction?.memberId === member.id && memberAction.type === 'rename' ? 'Renaming' : 'Edit Name'}
                                                            aria-label={memberAction?.memberId === member.id && memberAction.type === 'rename' ? `Renaming ${member.name}` : `Edit name for ${member.name}`}
                                                        >
                                                            <EditIcon className="w-4 h-4" />
                                                        </button>

                                                        {member.role === 'child' && (
                                                            <>
                                                                <button
                                                                    onClick={() => void handleResetMemberPin(member)}
                                                                    disabled={Boolean(memberAction)}
                                                                    className="p-1.5 rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-500 hover:text-indigo-600 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                                                                    title={memberAction?.memberId === member.id && memberAction.type === 'pin' ? 'Resetting PIN' : 'Reset PIN'}
                                                                    aria-label={memberAction?.memberId === member.id && memberAction.type === 'pin' ? `Resetting PIN for ${member.name}` : `Reset PIN for ${member.name}`}
                                                                >
                                                                    <KeyIcon className="w-4 h-4" />
                                                                </button>
                                                                <button
                                                                    onClick={() => void handleToggleMemberStatus(member)}
                                                                    disabled={Boolean(memberAction)}
                                                                    className={`p-1.5 rounded hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${member.suspended ? 'text-green-600' : 'text-orange-500'}`}
                                                                    title={memberAction?.memberId === member.id && memberAction.type === 'status' ? 'Saving status' : member.suspended ? 'Unsuspend' : 'Suspend'}
                                                                    aria-label={memberAction?.memberId === member.id && memberAction.type === 'status' ? `Saving status for ${member.name}` : `${member.suspended ? 'Unsuspend' : 'Suspend'} ${member.name}`}
                                                                >
                                                                    {member.suspended ? <CheckIcon className="w-4 h-4" /> : <CloseIcon className="w-4 h-4" />}
                                                                </button>
                                                            </>
                                                        )}

                                                        <button
                                                            onClick={() => void handleRemoveMember(member)}
                                                            disabled={Boolean(memberAction)}
                                                            className="p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/20 text-gray-400 hover:text-red-500 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                                                            title={memberAction?.memberId === member.id && memberAction.type === 'remove' ? 'Removing user' : 'Remove User'}
                                                            aria-label={memberAction?.memberId === member.id && memberAction.type === 'remove' ? `Removing ${member.name}` : `Remove ${member.name}`}
                                                        >
                                                            <TrashIcon className="w-4 h-4" />
                                                        </button>
                                                    </>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        {/* Danger Zone */}
                        {(onResetFamilyData || onDeleteFamily) && (
                            <div className="mt-8 border-t border-red-200 dark:border-red-900/30 pt-8">
                                <h3 className="text-red-600 dark:text-red-400 font-bold mb-2">Danger Zone</h3>
                                <p className="text-sm text-gray-500 mb-4">Irreversible actions that affect the entire family.</p>
                                <div className="flex flex-wrap gap-3">
                                    {onResetFamilyData && !family.deletionPending && (
                                        <button
                                            onClick={handleResetFamilyData}
                                            disabled={isResettingFamily || isDeletingFamily}
                                            className="px-4 py-2 bg-red-50 dark:bg-red-900/10 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors text-sm font-bold disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            {isResettingFamily ? 'Resetting Family Data…' : 'Reset Family Data'}
                                        </button>
                                    )}
                                    {onDeleteFamily && (
                                        <button
                                            onClick={() => {
                                                setDeleteConfirmation('');
                                                setDeleteFamilyError('');
                                                setShowDeleteFamilyModal(true);
                                            }}
                                            disabled={isResettingFamily || isDeletingFamily}
                                            className="px-4 py-2 bg-red-600 text-white border border-red-700 rounded-lg hover:bg-red-700 transition-colors text-sm font-bold disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            Delete family and account
                                        </button>
                                    )}
                                </div>
                                {resetFamilyError && (
                                    <p role="alert" className="mt-3 text-sm font-semibold text-red-600 dark:text-red-400">
                                        {resetFamilyError}
                                    </p>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* === GENERAL TAB === */}
            {activeTab === 'general' && (
                <div className="space-y-8 animate-fade-in">

                    {/* Device Storage & Media Cache Manager */}
                    <div className="glass-panel p-8 rounded-3xl shadow-lg border border-white/20">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
                            <div>
                                <h3 className="text-xl font-bold flex items-center gap-2 text-gray-800 dark:text-white">
                                    <span>💾</span> Device Media Storage & Cache
                                </h3>
                                <p className="text-gray-600 dark:text-gray-300 text-sm mt-1">
                                    Controls on-device video caching for offline playback on iPad (Safari) and Android.
                                </p>
                            </div>
                            <button
                                onClick={handleClearCache}
                                disabled={isClearingCache || cacheStats.totalVideos === 0}
                                className="px-5 py-2.5 bg-gray-100 dark:bg-gray-800 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/30 text-gray-700 dark:text-gray-300 rounded-xl font-semibold text-sm transition-all border border-gray-200 dark:border-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                title="Free up device disk space immediately"
                            >
                                {isClearingCache ? 'Clearing...' : 'Clear Video Cache'}
                            </button>
                        </div>

                        {cacheError && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-300">{cacheError}</p>}
                        {cacheMessage && <p role="status" className="mb-3 text-sm text-green-700 dark:text-green-300">{cacheMessage}</p>}
                        {/* Storage Meter */}
                        <div className="space-y-2 mb-4">
                            <div className="flex justify-between text-sm font-semibold text-gray-700 dark:text-gray-300">
                                <span>Used: {cacheStats.formattedSize} ({cacheStats.totalVideos} videos)</span>
                                <span>Max Cap: 500 MB</span>
                            </div>
                            <div className="w-full bg-gray-200 dark:bg-gray-700 h-3 rounded-full overflow-hidden">
                                <div
                                    className="bg-brand-500 h-full rounded-full transition-all duration-500"
                                    style={{ width: `${Math.min(100, Math.max(0, cacheStats.usagePercent))}%` }}
                                />
                            </div>
                        </div>

                        <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800/40 rounded-2xl text-xs text-blue-800 dark:text-blue-200 leading-relaxed">
                            HAEVN keeps up to {Math.round(MAX_CACHE_BYTES / (1024 * 1024))} MB or 15 offline videos. Older downloads expire after 7 days. Your browser may clear downloads sooner when device storage is low.
                        </div>
                    </div>

                    {/* Notification Section */}
                    <div className="glass-panel p-8 rounded-3xl shadow-lg border border-white/20">
                        <h3 className="text-xl font-bold mb-4 flex items-center gap-2">
                            Notification Settings
                        </h3>
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                            <div>
                                <p className="text-gray-600 dark:text-gray-300">Get notified about new wishes and activities.</p>
                                <p className="text-sm font-medium mt-2">
                                    Permission: <span className={`capitalize font-bold ${notificationPermission === 'granted' ? 'text-green-500' : notificationPermission === 'denied' ? 'text-red-500' : 'text-yellow-500'}`}>{notificationPermission}</span>
                                </p>
                                <p className="text-sm font-medium mt-1">
                                    Delivery: <span className={`font-bold ${notificationDelivery === 'registered' ? 'text-green-500' : notificationDelivery === 'error' ? 'text-red-500' : notificationDelivery === 'local-only' ? 'text-yellow-600 dark:text-yellow-400' : 'text-gray-500'}`}>
                                        {notificationDelivery === 'registered' ? 'Push enabled' : notificationDelivery === 'local-only' ? 'Local only' : notificationDelivery === 'error' ? 'Needs attention' : notificationDelivery === 'enabling' ? 'Connecting…' : 'Not connected'}
                                    </span>
                                </p>
                                {notificationMessage && (
                                    <p role={notificationDelivery === 'error' ? 'alert' : 'status'} className={`text-sm mt-2 ${notificationDelivery === 'error' ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>
                                        {notificationMessage}
                                    </p>
                                )}
                            </div>
                            <button
                                onClick={handleEnableNotifications}
                                disabled={notificationDelivery === 'enabling' || notificationDelivery === 'registered'}
                                className="bg-gradient-to-r from-indigo-600 to-purple-600 text-white font-bold py-3 px-6 rounded-xl hover:shadow-lg hover:scale-105 transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:shadow-none"
                                title="Enable cross-device push notifications"
                            >
                                {notificationDelivery === 'registered' ? 'Enabled' : notificationDelivery === 'enabling' ? 'Enabling…' : 'Enable notifications'}
                            </button>
                        </div>
                    </div>

                    {notificationPermission === 'denied' && <p className="text-sm text-gray-600 dark:text-gray-300">Notifications are blocked. Allow notifications for HAEVN in your browser or device settings, then return here and try again.</p>}

                    {/* Parental Controls Section */}
                    {currentUser.role === 'parent' && (
                        <fieldset disabled={isSavingControls || controlsUnavailable} aria-label="Parental controls" className="min-w-0 glass-panel p-5 sm:p-8 rounded-3xl shadow-lg border border-white/20 disabled:opacity-70">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
                                <h3 className="text-xl font-bold">Parental Controls</h3>
                                {family && family.members.some(m => m.role === 'child') && (
                                    <div className="flex flex-wrap items-center gap-2 bg-gray-100 dark:bg-gray-800 p-1 rounded-xl">
                                        <button
                                            onClick={() => setSelectedChildId('all')}
                                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${selectedChildId === 'all' ? 'bg-white dark:bg-gray-700 text-brand-600 dark:text-brand-300 shadow-sm' : 'text-gray-500'}`}
                                        >
                                            All Kids
                                        </button>
                                        {family.members.filter(m => m.role === 'child').map(child => (
                                            <button
                                                key={child.id}
                                                onClick={() => setSelectedChildId(child.id)}
                                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${selectedChildId === child.id ? 'bg-white dark:bg-gray-700 text-brand-600 dark:text-brand-300 shadow-sm' : 'text-gray-500'}`}
                                            >
                                                {child.name}
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {controlsConflict && <div role="alert" className="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                                These settings changed on another device. Reload the saved settings before making more changes.
                                <button type="button" onClick={reloadControls} className="block mt-2 min-h-11 underline font-bold">Reload saved controls</button>
                            </div>}
                            {selectedChildId !== 'all' && localControls.childOverrides?.[selectedChildId] && <button type="button" className="mb-4 min-h-11 text-sm underline font-semibold" onClick={() => {
                                setLocalControls(previous => {
                                    const childOverrides = { ...previous.childOverrides };
                                    delete childOverrides[selectedChildId];
                                    return { ...previous, childOverrides };
                                });
                            }}>Use family defaults for this child</button>}

                            {/* Master Toggle */}
                            <div className="flex items-center justify-between pb-8 border-b border-gray-200 dark:border-gray-700">
                                <div>
                                    <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">Enable Controls</h3>
                                    <p className="text-sm text-gray-500 dark:text-gray-400">Turn all time limits and schedules on or off.</p>
                                </div>
                                <label htmlFor="toggle" className="flex items-center cursor-pointer hover:scale-105 transition-transform" title="Toggle all parental controls on or off">
                                    <div className="relative">
                                        <input type="checkbox" id="toggle" aria-label="Enable parental controls" className="sr-only" name="isEnabled" checked={localControls.isEnabled} onChange={handleInputChange} />
                                        <div className={`block w-14 h-8 rounded-full transition-colors ${localControls.isEnabled ? 'bg-indigo-200 dark:bg-indigo-900' : 'bg-gray-300 dark:bg-gray-600'}`}></div>
                                        <div className={`dot absolute left-1 top-1 bg-white w-6 h-6 rounded-full transition-transform shadow-md ${localControls.isEnabled ? 'translate-x-full bg-indigo-600' : ''}`}></div>
                                    </div>
                                </label>
                            </div>

                            {/* Strict Privacy Toggle */}
                            <div className="flex items-center justify-between py-6 border-b border-gray-200 dark:border-gray-700">
                                <div>
                                    <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">Strict Privacy Mode</h3>
                                    <p className="text-sm text-gray-500 dark:text-gray-400 font-normal">Require private playback. Videos that cannot play privately stay blocked.</p>
                                </div>
                                <label htmlFor="strictPrivacyToggle" className="flex items-center cursor-pointer hover:scale-105 transition-transform" title="Toggle strict privacy mode">
                                    <div className="relative">
                                        <input type="checkbox" id="strictPrivacyToggle" aria-label="Strict privacy mode" className="sr-only" name="strictPrivacy" checked={localControls.strictPrivacy || false} onChange={handleInputChange} />
                                        <div className={`block w-14 h-8 rounded-full transition-colors ${localControls.strictPrivacy ? 'bg-indigo-200 dark:bg-indigo-900' : 'bg-gray-300 dark:bg-gray-600'}`}></div>
                                        <div className={`dot absolute left-1 top-1 bg-white w-6 h-6 rounded-full transition-transform shadow-md ${localControls.strictPrivacy ? 'translate-x-full bg-indigo-600' : ''}`}></div>
                                    </div>
                                </label>
                            </div>

                            {/* Controls Content */}
                            <div className={`mt-8 space-y-8 transition-all duration-300 ${localControls.isEnabled ? 'opacity-100 translate-y-0' : 'opacity-50 translate-y-2 pointer-events-none grayscale'}`}>

                                {/* Time Limit Slider */}
                                <div>
                                    <div className="flex justify-between items-end mb-4">
                                        <div>
                                            <h3 className="text-lg font-semibold text-gray-800 dark:text-gray-200">
                                                {selectedChildId === 'all' ? 'Daily Time Limit' : `Daily Time Limit for ${family?.members.find(m => m.id === selectedChildId)?.name}`}
                                            </h3>
                                            <p className="text-sm text-gray-500 dark:text-gray-400">Maximum daily watch time.</p>
                                        </div>
                                        <span className="text-2xl font-bold text-indigo-600 dark:text-indigo-400 font-mono">
                                            {selectedChildId === 'all'
                                                ? localControls.dailyTimeLimit
                                                : (localControls.childOverrides?.[selectedChildId]?.dailyTimeLimit ?? localControls.dailyTimeLimit)
                                            }<span className="text-sm text-gray-400 ml-1">min</span>
                                        </span>
                                    </div>
                                    <input
                                        type="range"
                                        aria-label="Daily time limit"
                                        disabled={!localControls.isEnabled}
                                        min="15"
                                        max="240"
                                        step="15"
                                        value={selectedChildId === 'all'
                                            ? localControls.dailyTimeLimit
                                            : (localControls.childOverrides?.[selectedChildId]?.dailyTimeLimit ?? localControls.dailyTimeLimit)
                                        }
                                        onChange={(e) => {
                                            const val = Number(e.target.value);
                                            if (selectedChildId === 'all') {
                                                setLocalControls(prev => ({ ...prev, dailyTimeLimit: val }));
                                            } else {
                                                setLocalControls(prev => ({
                                                    ...prev,
                                                    childOverrides: {
                                                        ...prev.childOverrides,
                                                        [selectedChildId]: {
                                                            ...prev.childOverrides?.[selectedChildId],
                                                            dailyTimeLimit: val
                                                        }
                                                    }
                                                }));
                                            }
                                        }}
                                        className="w-full h-3 bg-gray-200 rounded-lg appearance-none cursor-pointer dark:bg-gray-700 accent-indigo-600 hover:accent-indigo-500"
                                    />
                                    <div className="flex justify-between text-xs text-gray-400 mt-2 font-mono">
                                        <span>15m</span>
                                        <span>4h</span>
                                    </div>
                                </div>

                                {/* Weekend Extra Bonus Time */}
                                <div className="p-4 bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800/40 rounded-2xl flex items-center justify-between">
                                    <div>
                                        <h4 className="font-bold text-purple-900 dark:text-purple-200 text-sm">🎉 Weekend Bonus Screen Time</h4>
                                        <p className="text-xs text-purple-700 dark:text-purple-300 mt-0.5">Automatically adds extra minutes on Saturdays and Sundays.</p>
                                    </div>
                                    <select
                                        aria-label="Weekend bonus time"
                                        disabled={!localControls.isEnabled}
                                        value={selectedChildId === 'all' ? localControls.weekendExtraMinutes || 0
                                            : localControls.childOverrides?.[selectedChildId]?.weekendBonusMinutes ?? localControls.weekendExtraMinutes ?? 0}
                                        onChange={(e) => {
                                            const val = Number(e.target.value);
                                            setLocalControls(prev => selectedChildId === 'all' ? { ...prev, weekendExtraMinutes: val } : {
                                                ...prev,
                                                childOverrides: { ...prev.childOverrides, [selectedChildId]: { ...prev.childOverrides?.[selectedChildId], weekendBonusMinutes: val } },
                                            });
                                        }}
                                        className="bg-white dark:bg-gray-800 border border-purple-300 dark:border-purple-700 rounded-xl px-3 py-2 text-sm font-semibold text-purple-900 dark:text-purple-200 focus:outline-none"
                                    >
                                        <option value={0}>No Extra Time</option>
                                        <option value={15}>+15 Minutes</option>
                                        <option value={30}>+30 Minutes</option>
                                        <option value={60}>+60 Minutes (1 hr)</option>
                                    </select>
                                </div>

                                {/* Schedule Inputs */}
                                <div>
                                    <h3 className="text-lg font-semibold mb-1 text-gray-800 dark:text-gray-200">Allowed Schedule (Bedtime Curfew)</h3>
                                    <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">When can they watch?</p>
                                    <div className="flex items-center gap-4">
                                        <div className="flex-1 bg-gray-50 dark:bg-gray-800/50 p-3 rounded-xl border border-gray-200 dark:border-gray-700">
                                            <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Start Time</label>
                                            <input
                                                type="time"
                                                aria-label="Start time"
                                                disabled={!localControls.isEnabled}
                                                name="start"
                                                value={selectedChildId === 'all'
                                                    ? localControls.schedule.start
                                                    : (localControls.childOverrides?.[selectedChildId]?.schedule?.start ?? localControls.schedule.start)
                                                }
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    if (selectedChildId === 'all') {
                                                        setLocalControls(prev => ({ ...prev, schedule: { ...prev.schedule, start: val } }));
                                                    } else {
                                                        setLocalControls(prev => ({
                                                            ...prev,
                                                            childOverrides: {
                                                                ...prev.childOverrides,
                                                                [selectedChildId]: {
                                                                    ...prev.childOverrides?.[selectedChildId],
                                                                    schedule: {
                                                                        start: val,
                                                                        end: prev.childOverrides?.[selectedChildId]?.schedule?.end ?? prev.schedule.end
                                                                    }
                                                                }
                                                            }
                                                        }));
                                                    }
                                                }}
                                                className="w-full bg-transparent font-mono text-lg font-bold text-gray-800 dark:text-white focus:outline-none"
                                            />
                                        </div>
                                        <div className="text-gray-400">to</div>
                                        <div className="flex-1 bg-gray-50 dark:bg-gray-800/50 p-3 rounded-xl border border-gray-200 dark:border-gray-700">
                                            <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">End Time</label>
                                            <input
                                                type="time"
                                                aria-label="End time"
                                                disabled={!localControls.isEnabled}
                                                name="end"
                                                value={selectedChildId === 'all'
                                                    ? localControls.schedule.end
                                                    : (localControls.childOverrides?.[selectedChildId]?.schedule?.end ?? localControls.schedule.end)
                                                }
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    if (selectedChildId === 'all') {
                                                        setLocalControls(prev => ({ ...prev, schedule: { ...prev.schedule, end: val } }));
                                                    } else {
                                                        setLocalControls(prev => ({
                                                            ...prev,
                                                            childOverrides: {
                                                                ...prev.childOverrides,
                                                                [selectedChildId]: {
                                                                    ...prev.childOverrides?.[selectedChildId],
                                                                    schedule: {
                                                                        start: prev.childOverrides?.[selectedChildId]?.schedule?.start ?? prev.schedule.start,
                                                                        end: val
                                                                    }
                                                                }
                                                            }
                                                        }));
                                                    }
                                                }}
                                                className="w-full bg-transparent font-mono text-lg font-bold text-gray-800 dark:text-white focus:outline-none"
                                            />
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div className="mt-10 pt-6 border-t border-gray-200 dark:border-gray-700 flex justify-end">
                                <button
                                    onClick={handleSaveChanges}
                                    disabled={isSavingControls || controlsConflict || controlsUnavailable}
                                    className={`
                                        bg-indigo-600 text-white font-bold py-3 px-8 rounded-xl hover:bg-indigo-700 transition-all transform hover:scale-105 shadow-lg shadow-indigo-500/30
                                        ${saved ? 'bg-green-500 hover:bg-green-600 ring-2 ring-green-300' : ''}
                                    `}
                                    title="Save parental control settings"
                                >
                                    {isSavingControls ? 'Saving…' : saved ? (
                                        <span className="flex items-center gap-2">Saved! ✨</span>
                                    ) : 'Save Changes'}
                                </button>
                            </div>
                            {controlsError && <p role="alert" className="mt-3 text-right text-sm font-semibold text-red-600 dark:text-red-400">{controlsError}</p>}
                        </fieldset>
                    )}
                </div>
            )}

            {/* === ABOUT TAB === */}
            {activeTab === 'about' && (
                <div className="glass-panel p-8 rounded-3xl shadow-lg max-w-2xl mb-8 animate-fade-in mx-auto">
                    <h3 className="text-2xl font-bold mb-4 flex items-center">
                        About HAEVN
                    </h3>
                    <p className="text-gray-600 dark:text-gray-300 leading-relaxed text-lg">
                        A private, parent-managed space for families to share and explore.
                    </p>
                    <div className="mt-8 text-xs text-gray-400">
                        Version 1.0.0 • Connected to {family.name}
                    </div>
                </div>
            )}

            {/* === ADD MEMBER MODAL === */}
            {showAddMemberModal && (
                <Modal
                    onClose={() => {
                        if (addMemberPendingRef.current) return;
                        setAddMemberError('');
                        setShowAddMemberModal(false);
                    }}
                    title="Add Family Member"
                    closeDisabled={isAddingMember}
                >
                    <div className="flex gap-2 mb-4 p-1 bg-gray-100 dark:bg-gray-800 rounded-lg">
                        <button
                            disabled={isAddingMember}
                            className={`flex-1 py-2 rounded-md font-medium text-sm transition-colors ${addMemberType === 'child' ? 'bg-white dark:bg-gray-700 text-indigo-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                            onClick={() => setAddMemberType('child')}
                        >
                            Child Account
                        </button>
                        <button
                            disabled={isAddingMember}
                            className={`flex-1 py-2 rounded-md font-medium text-sm transition-colors ${addMemberType === 'parent' ? 'bg-white dark:bg-gray-700 text-indigo-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                            onClick={() => setAddMemberType('parent')}
                        >
                            Invite Adult
                        </button>
                    </div>

                    <div className="space-y-4">
                        {addMemberType === 'child' ? (
                            <div>
                                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Child's Name</label>
                                <input
                                    type="text"
                                    value={newMemberName}
                                    disabled={isAddingMember}
                                    onChange={e => setNewMemberName(e.target.value)}
                                    placeholder="e.g., Leo"
                                    className="w-full p-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 focus:ring-2 focus:ring-indigo-500 outline-none"
                                />
                                <p className="text-xs text-gray-500 mt-2">Creates a managed account with PIN login.</p>
                            </div>
                        ) : (
                            <div>
                                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Email Address</label>
                                <input
                                    type="email"
                                    value={newMemberEmail}
                                    disabled={isAddingMember}
                                    onChange={e => setNewMemberEmail(e.target.value)}
                                    placeholder="friend@example.com"
                                    className="w-full p-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 focus:ring-2 focus:ring-indigo-500 outline-none"
                                />
                                <p className="text-xs text-gray-500 mt-2">Sends an invitation to join the family.</p>
                            </div>
                        )}

                        <div>
                            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Relationship / Title <span className="text-gray-400 font-normal">(Optional)</span></label>
                            <input
                                type="text"
                                value={newMemberRelationship}
                                disabled={isAddingMember}
                                onChange={e => setNewMemberRelationship(e.target.value)}
                                placeholder="e.g. Grandma, Uncle Bob"
                                className="w-full p-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 focus:ring-2 focus:ring-indigo-500 outline-none"
                            />
                        </div>

                        <button
                            onClick={handleAddMemberSubmit}
                            disabled={isAddingMember || (addMemberType === 'child' ? !newMemberName.trim() : !newMemberEmail.trim())}
                            className="w-full py-3 bg-indigo-600 text-white font-bold rounded-xl mt-4 hover:bg-indigo-700 transition-colors disabled:opacity-50"
                        >
                            {isAddingMember
                                ? addMemberType === 'child' ? 'Creating Account…' : 'Sending Invitation…'
                                : addMemberType === 'child' ? 'Create Account' : 'Send Invitation'}
                        </button>
                        {addMemberError && (
                            <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700 dark:bg-red-900/20 dark:text-red-300">
                                {addMemberError}
                            </p>
                        )}
                    </div>
                </Modal>
            )}

            {/* === SUCCESS MODAL === */}
            {newlyAddedChild && (
                <Modal onClose={() => {
                    if (copyingTarget === 'child') return;
                    setClipboardFeedback(null);
                    setNewlyAddedChild(null);
                }} title="Child Access Ready">
                    <div className="text-center py-4">
                        <div className="w-16 h-16 bg-green-100 text-green-600 rounded-full flex items-center justify-center mx-auto mb-4">
                            <CheckIcon className="w-8 h-8" />
                        </div>
                        <p className="text-lg font-bold text-gray-800 dark:text-white mb-1">{newlyAddedChild.name}</p>
                        <p className="text-gray-500 mb-6">Use this exact name together with the PIN below. The PIN is shown only once.</p>

                        <div className="bg-gray-100 dark:bg-gray-800 p-6 rounded-2xl mb-6 relative overflow-hidden group">
                            <p className="text-xs text-gray-500 uppercase font-bold tracking-wider mb-2">Login PIN</p>
                            <p className="text-4xl font-mono font-bold tracking-[.2em] text-indigo-600 dark:text-indigo-400 select-all">
                                {newlyAddedChild.joinPin}
                            </p>
                        </div>

                        <button
                            onClick={async () => {
                                if (newlyAddedChild.joinPin) await handleCopyCredentials(newlyAddedChild.name, newlyAddedChild.joinPin);
                            }}
                            disabled={copyingTarget === 'child'}
                            className="w-full py-3 bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-bold rounded-xl mb-3 hover:bg-indigo-100 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {copyingTarget === 'child' ? 'Copying…' : 'Copy Name + PIN'}
                        </button>
                        {clipboardFeedback?.target === 'child' && (
                            <div
                                role={clipboardFeedback.status === 'error' ? 'alert' : 'status'}
                                className={`rounded-xl p-3 text-left text-sm ${clipboardFeedback.status === 'error'
                                    ? 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300'
                                    : 'bg-green-50 text-green-700 dark:bg-green-900/20 dark:text-green-300'}`}
                            >
                                <p className="font-semibold">{clipboardFeedback.message}</p>
                                {clipboardFeedback.status === 'error' && (
                                    <textarea
                                        aria-label="Child login details for manual copy"
                                        readOnly
                                        value={clipboardFeedback.text}
                                        onFocus={event => event.currentTarget.select()}
                                        className="mt-2 h-28 w-full resize-none rounded-lg border border-red-200 bg-white p-2 font-mono text-xs text-gray-900 dark:border-red-800 dark:bg-gray-950 dark:text-white"
                                    />
                                )}
                            </div>
                        )}
                    </div>
                </Modal>
            )}

            {newlyInvitedAdult && (
                <Modal onClose={() => {
                    if (copyingTarget === 'invite') return;
                    setClipboardFeedback(null);
                    setNewlyInvitedAdult(null);
                }} title="Secure Invitation Ready">
                    <div className="space-y-4 py-2">
                        <p className="text-sm text-gray-600 dark:text-gray-300">
                            {newlyInvitedAdult.name} must open this expiring link and sign in with the verified address <span className="font-semibold">{newlyInvitedAdult.email}</span>.
                        </p>
                        <div className="rounded-xl bg-gray-100 p-3 text-xs font-mono break-all dark:bg-gray-800">
                            {newlyInvitedAdult.inviteUrl}
                        </div>
                        {newlyInvitedAdult.inviteExpiresAt && (
                            <p className="text-xs text-gray-500">Expires {new Date(newlyInvitedAdult.inviteExpiresAt).toLocaleString()}.</p>
                        )}
                        <button
                            onClick={async () => {
                                if (newlyInvitedAdult.inviteUrl) {
                                    await copyText('invite', newlyInvitedAdult.inviteUrl, 'Secure invite copied to the clipboard.');
                                }
                            }}
                            disabled={copyingTarget === 'invite' || !newlyInvitedAdult.inviteUrl}
                            className="w-full rounded-xl bg-indigo-600 py-3 font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {copyingTarget === 'invite' ? 'Copying…' : 'Copy Secure Invite'}
                        </button>
                        {clipboardFeedback?.target === 'invite' && (
                            <div
                                role={clipboardFeedback.status === 'error' ? 'alert' : 'status'}
                                className={`rounded-xl p-3 text-sm ${clipboardFeedback.status === 'error'
                                    ? 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300'
                                    : 'bg-green-50 text-green-700 dark:bg-green-900/20 dark:text-green-300'}`}
                            >
                                <p className="font-semibold">{clipboardFeedback.message}</p>
                                {clipboardFeedback.status === 'error' && (
                                    <textarea
                                        aria-label="Invitation link for manual copy"
                                        readOnly
                                        value={clipboardFeedback.text}
                                        onFocus={event => event.currentTarget.select()}
                                        className="mt-2 h-24 w-full resize-none rounded-lg border border-red-200 bg-white p-2 font-mono text-xs text-gray-900 dark:border-red-800 dark:bg-gray-950 dark:text-white"
                                    />
                                )}
                            </div>
                        )}
                        {newlyInvitedAdult.inviteMailtoUrl && (
                            <a
                                href={newlyInvitedAdult.inviteMailtoUrl}
                                className="block w-full rounded-xl border border-gray-200 py-3 text-center font-bold dark:border-gray-700"
                            >
                                Open Email App
                            </a>
                        )}
                    </div>
                </Modal>
            )}

            {showDeleteFamilyModal && onDeleteFamily && (
                <Modal
                    onClose={isDeletingFamily ? () => undefined : () => setShowDeleteFamilyModal(false)}
                    title="Permanently delete family"
                >
                    <div className="space-y-4">
                        <p className="text-sm text-gray-600 dark:text-gray-300">
                            This permanently deletes <strong>{family.name}</strong>, all child accounts, saved content,
                            media, invitations, history, and your owner account. Other active adults must be removed first.
                        </p>
                        <p className="text-sm font-semibold text-red-600 dark:text-red-400">
                            Type the exact family name or DELETE to confirm.
                        </p>
                        <input
                            aria-label="Deletion confirmation"
                            autoComplete="off"
                            value={deleteConfirmation}
                            onChange={event => setDeleteConfirmation(event.target.value)}
                            disabled={isDeletingFamily}
                            className="w-full rounded-xl border border-red-300 bg-white p-3 outline-none focus:ring-2 focus:ring-red-500 dark:border-red-800 dark:bg-gray-900"
                        />
                        {deleteFamilyError && (
                            <p role="alert" className="text-sm font-semibold text-red-600 dark:text-red-400">
                                {deleteFamilyError}
                            </p>
                        )}
                        <button
                            onClick={handleDeleteFamily}
                            disabled={isDeletingFamily || !(
                                deleteConfirmation.trim() === 'DELETE'
                                || deleteConfirmation.trim() === family.name.trim()
                            )}
                            className="w-full rounded-xl bg-red-600 py-3 font-bold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {isDeletingFamily ? 'Deleting permanently…' : 'Permanently delete family and account'}
                        </button>
                    </div>
                </Modal>
            )}
        </div>
    );
};

export default SettingsView;
