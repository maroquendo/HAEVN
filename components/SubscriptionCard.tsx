import React, { useState } from 'react';
import { Subscription } from '../types';
import { getChannelSubscription } from '../services/subscriptionService';

interface SubscriptionCardProps {
  subscription: Subscription;
  canManage?: boolean;
  onUnsubscribe?: (subscriptionId: string) => void | Promise<void>;
  onRefresh?: (subscriptionId: string) => void | { videosImported?: number } | Promise<void | { videosImported?: number }>;
}

const SubscriptionCard: React.FC<SubscriptionCardProps> = ({
  subscription,
  canManage = false,
  onUnsubscribe,
  onRefresh,
}) => {
  const channel = getChannelSubscription(subscription);
  const [pendingAction, setPendingAction] = useState<'refresh' | 'unsubscribe' | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const runAction = async (action: 'refresh' | 'unsubscribe') => {
    const handler = action === 'refresh' ? onRefresh : onUnsubscribe;
    if (!handler) return;

    setError('');
    setStatus('');
    setPendingAction(action);
    try {
      const result = await handler(subscription.id);
      if (action === 'refresh' && result && typeof result === 'object') {
        const imported = Math.max(0, Number(result.videosImported || 0));
        setStatus(imported === 0
          ? 'Channel is up to date.'
          : `${imported} new ${imported === 1 ? 'video' : 'videos'} added.`);
      }
    } catch (actionError) {
      console.error(`Failed to ${action} subscription:`, actionError);
      setError(actionError instanceof Error ? actionError.message : `Could not ${action} this channel.`);
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <article className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-4 flex items-start gap-4">
      <img
        src={channel.avatarUrl}
        alt={`${channel.name} avatar`}
        className="w-16 h-16 rounded-full object-cover bg-gray-100 dark:bg-gray-700"
      />
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-lg font-bold text-gray-800 dark:text-white truncate">{channel.name}</h3>
          <span className="text-[11px] font-bold uppercase tracking-wide rounded-full bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 px-2 py-0.5">
            {channel.platform}
          </span>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1 line-clamp-2">{channel.description}</p>
        <a
          href={channel.channelUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block mt-2 text-sm text-indigo-600 dark:text-indigo-400 hover:underline"
        >
          Open channel
        </a>
        {channel.lastRefreshedAt && (
          <p className="mt-1 text-xs text-gray-400">Updated {new Date(channel.lastRefreshedAt).toLocaleString()}</p>
        )}
        {status && <p role="status" className="mt-2 text-sm text-emerald-600 dark:text-emerald-400">{status}</p>}
        {error && <p role="alert" className="mt-2 text-sm text-red-500">{error}</p>}
      </div>

      {canManage && (onRefresh || onUnsubscribe) && (
        <div className="flex flex-col gap-2 shrink-0">
          {onRefresh && (
            <button
              type="button"
              onClick={() => void runAction('refresh')}
              disabled={pendingAction !== null}
              className="bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-semibold py-2 px-3 rounded-full hover:bg-gray-200 dark:hover:bg-gray-600 transition disabled:opacity-50"
              title={`Refresh ${channel.name}`}
            >
              {pendingAction === 'refresh' ? 'Refreshing…' : 'Refresh'}
            </button>
          )}
          {onUnsubscribe && (
            <button
              type="button"
              onClick={() => void runAction('unsubscribe')}
              disabled={pendingAction !== null}
              className="border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 font-semibold py-2 px-3 rounded-full hover:bg-red-50 dark:hover:bg-red-950/30 transition disabled:opacity-50"
              title={`Unsubscribe from ${channel.name}`}
            >
              {pendingAction === 'unsubscribe' ? 'Removing…' : 'Unsubscribe'}
            </button>
          )}
        </div>
      )}
    </article>
  );
};

export default SubscriptionCard;
