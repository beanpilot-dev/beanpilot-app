import { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.financeagent.app',
  appName: 'Finance Agent',
  webDir: 'dist',
  server: {
    // In production, point this to your deployed API host so the
    // Capacitor WebView can reach it from an iOS/Android device.
    // androidScheme: 'https',
  },
}

export default config
