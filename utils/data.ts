import { AppData, ParentalControls, User } from '../types';

export const DEFAULT_PARENTAL_CONTROLS: ParentalControls = {
  dailyTimeLimit: 60,
  schedule: {
    start: '09:00',
    end: '18:00',
  },
  isEnabled: false,
  strictPrivacy: true,
};

/**
 * Empty defaults for a newly provisioned family or a missing settings record.
 * Production clients never seed demo accounts, videos, subscriptions, or wishes.
 */
const getInitialData = (_creator?: User): AppData => ({
  videos: [],
  subscriptions: [],
  wishes: [],
  parentalControls: {
    ...DEFAULT_PARENTAL_CONTROLS,
    schedule: { ...DEFAULT_PARENTAL_CONTROLS.schedule },
  },
  dailyWatchTime: 0,
  lastResetDate: new Date().toDateString(),
});

export default getInitialData;
