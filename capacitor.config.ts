import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.haevn.app',
  appName: 'HAEVN',
  webDir: 'dist',
  plugins: {
    FirebaseAppCheck: {
      isTokenAutoRefreshEnabled: true
    },
    FirebaseAuthentication: {
      providers: ['google.com'],
      skipNativeAuth: false
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert']
    }
  }
};

export default config;
