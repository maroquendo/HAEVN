import React, { useMemo, useState } from 'react';
import { Subscription } from '../types';
import {
  ChannelMetadata,
  ChannelSubscription,
  inferSubscriptionPlatform,
  normalizeChannelUrl,
  resolveChannelMetadata,
} from '../services/subscriptionService';
import { CloseIcon } from './icons';

interface AddSubscriptionFormProps {
  onAddSubscription: (subscription: Subscription) => void | Promise<void>;
  onClose: () => void;
}

const AddSubscriptionForm: React.FC<AddSubscriptionFormProps> = ({ onAddSubscription, onClose }) => {
  const [channelUrl, setChannelUrl] = useState('');
  const [name, setName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [description, setDescription] = useState('');
  const [resolvedMetadata, setResolvedMetadata] = useState<ChannelMetadata | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [isResolving, setIsResolving] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const platform = useMemo(() => {
    if (!channelUrl.trim()) return null;
    try {
      return inferSubscriptionPlatform(channelUrl);
    } catch {
      return null;
    }
  }, [channelUrl]);

  const handleResolve = async () => {
    setError('');
    setStatus('');
    if (!channelUrl.trim()) {
      setError('Enter a channel URL first.');
      return;
    }
    try {
      if (inferSubscriptionPlatform(channelUrl) !== 'youtube') {
        setError('Automatic subscriptions currently support YouTube channels only.');
        return;
      }
    } catch {
      setError('Enter a valid YouTube channel URL.');
      return;
    }

    setIsResolving(true);
    try {
      const metadata = await resolveChannelMetadata(channelUrl);
      setResolvedMetadata(metadata);
      setChannelUrl(metadata.canonicalUrl);
      setName(metadata.name);
      setAvatarUrl(metadata.avatarUrl || '');
      setDescription(metadata.description || '');
      setStatus('Channel details loaded. Review them before subscribing.');
    } catch (resolveError) {
      console.warn('Channel metadata lookup failed:', resolveError);
      setStatus('Automatic lookup is unavailable. You can still enter the channel details manually.');
    } finally {
      setIsResolving(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setStatus('');

    if (!channelUrl.trim() || !name.trim()) {
      setError('Channel URL and channel name are required.');
      return;
    }

    let normalizedChannelUrl: string;
    try {
      normalizedChannelUrl = normalizeChannelUrl(channelUrl);
      if (avatarUrl.trim()) normalizeChannelUrl(avatarUrl);
    } catch {
      setError('Please enter valid http or https URLs.');
      return;
    }
    if (inferSubscriptionPlatform(normalizedChannelUrl) !== 'youtube'
      || (resolvedMetadata && resolvedMetadata.platform !== 'youtube')) {
      setError('Automatic subscriptions currently support YouTube channels only.');
      return;
    }

    const normalizedName = name.trim();
    const externalId = resolvedMetadata?.externalChannelId;
    const newSubscription: ChannelSubscription = {
      id: externalId || `sub_${Date.now().toString(36)}`,
      name: normalizedName,
      channelUrl: resolvedMetadata?.canonicalUrl || normalizedChannelUrl,
      platform: resolvedMetadata?.platform || inferSubscriptionPlatform(normalizedChannelUrl),
      externalChannelId: externalId,
      feedUrl: resolvedMetadata?.feedUrl,
      avatarUrl: avatarUrl.trim()
        || '/apple-touch-icon.png',
      description: description.trim() || `Videos from ${normalizedName}.`,
    };

    setIsSaving(true);
    try {
      await onAddSubscription(newSubscription);
      onClose();
    } catch (saveError) {
      console.error('Failed to save subscription:', saveError);
      setError(saveError instanceof Error ? saveError.message : 'Could not save this subscription.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black bg-opacity-60 z-40 flex justify-center items-center p-4 animate-fade-in">
      <div className="bg-white dark:bg-gray-800 p-6 rounded-2xl shadow-2xl w-full max-w-md relative max-h-[90vh] overflow-y-auto">
        <button onClick={onClose} className="absolute top-4 right-4 text-gray-500 hover:text-gray-800 dark:hover:text-white transition" aria-label="Close form" title="Close form">
          <CloseIcon />
        </button>
        <h2 className="text-2xl font-bold text-gray-800 dark:text-white mb-2">Add Channel</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-6">Subscribe using a YouTube channel’s public page, not an individual video link.</p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="subscription-channel-url" className="block text-sm font-semibold text-gray-700 dark:text-gray-200 mb-1">Channel URL</label>
            <div className="flex gap-2">
              <input
                id="subscription-channel-url"
                type="url"
                placeholder="https://www.youtube.com/@channel"
                value={channelUrl}
                onChange={(event) => {
                  setChannelUrl(event.target.value);
                  setResolvedMetadata(null);
                }}
                className="min-w-0 flex-1 p-3 bg-gray-100 dark:bg-gray-700 rounded-lg border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
                required
              />
              <button
                type="button"
                onClick={handleResolve}
                disabled={isResolving || !channelUrl.trim()}
                className="px-3 py-2 rounded-lg bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-semibold disabled:opacity-50"
              >
                {isResolving ? 'Loading…' : 'Fetch info'}
              </button>
            </div>
            {platform && <p className="mt-1 text-xs text-gray-500 capitalize">Platform: {platform}</p>}
          </div>

          <div>
            <label htmlFor="subscription-name" className="block text-sm font-semibold text-gray-700 dark:text-gray-200 mb-1">Channel name</label>
            <input
              id="subscription-name"
              type="text"
              placeholder="Channel Name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-lg border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
              required
            />
          </div>

          <div>
            <label htmlFor="subscription-avatar" className="block text-sm font-semibold text-gray-700 dark:text-gray-200 mb-1">Avatar URL <span className="font-normal text-gray-400">(optional)</span></label>
            <input
              id="subscription-avatar"
              type="url"
              placeholder="https://…"
              value={avatarUrl}
              onChange={(event) => setAvatarUrl(event.target.value)}
              className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-lg border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
            />
          </div>

          <div>
            <label htmlFor="subscription-description" className="block text-sm font-semibold text-gray-700 dark:text-gray-200 mb-1">Description <span className="font-normal text-gray-400">(optional)</span></label>
            <textarea
              id="subscription-description"
              placeholder="What does this channel make?"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-lg border-2 border-transparent focus:border-indigo-500 focus:outline-none transition h-24 resize-none text-gray-800 dark:text-gray-200"
            />
          </div>

          {status && <p role="status" className="text-indigo-600 dark:text-indigo-300 text-sm">{status}</p>}
          {error && <p role="alert" className="text-red-500 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={isSaving}
            className="w-full p-3 bg-indigo-600 text-white font-bold rounded-lg hover:bg-indigo-700 transition-all duration-300 disabled:opacity-50"
            title="Add channel subscription"
          >
            {isSaving ? 'Adding…' : 'Subscribe'}
          </button>
        </form>
      </div>
    </div>
  );
};

export default AddSubscriptionForm;
