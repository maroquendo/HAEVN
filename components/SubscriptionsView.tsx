import React from 'react';
import { Subscription } from '../types';
import SubscriptionCard from './SubscriptionCard';
import { UploadIcon } from './icons';

interface SubscriptionsViewProps {
  subscriptions: Subscription[];
  userRole: 'parent' | 'child';
  onAddSubscriptionClick: () => void;
  onUnsubscribe?: (subscriptionId: string) => void | Promise<void>;
  onRefreshSubscription?: (subscriptionId: string) => void | { videosImported?: number } | Promise<void | { videosImported?: number }>;
}

const SubscriptionsView: React.FC<SubscriptionsViewProps> = ({
  subscriptions,
  userRole,
  onAddSubscriptionClick,
  onUnsubscribe,
  onRefreshSubscription,
}) => {
  const canManage = userRole === 'parent';

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center mb-6 gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-800 dark:text-white">Subscribed Channels</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {canManage ? 'Manage the channel sources approved for this family.' : 'Channels approved by your family.'}
          </p>
        </div>
        {canManage && (
          <button
            onClick={onAddSubscriptionClick}
            className="flex items-center justify-center space-x-2 bg-indigo-600 text-white font-bold py-2 px-4 rounded-lg hover:bg-indigo-700 transition"
            title="Add a new channel subscription"
          >
            <UploadIcon className="w-5 h-5" />
            <span>Add Channel</span>
          </button>
        )}
      </div>

      {subscriptions.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-6">
          {subscriptions.map(subscription => (
            <SubscriptionCard
              key={subscription.id}
              subscription={subscription}
              canManage={canManage}
              onUnsubscribe={onUnsubscribe}
              onRefresh={onRefreshSubscription}
            />
          ))}
        </div>
      ) : (
        <div className="text-center text-gray-500 dark:text-gray-400 mt-8 rounded-2xl border border-dashed border-gray-300 dark:border-gray-700 p-8">
          <p>No channels have been approved yet.</p>
          {canManage && (
            <button type="button" onClick={onAddSubscriptionClick} className="mt-3 text-indigo-600 dark:text-indigo-400 font-semibold hover:underline">
              Add the first channel
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default SubscriptionsView;
