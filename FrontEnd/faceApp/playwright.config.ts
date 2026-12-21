import { defineConfig } from '@playwright/test';

const origin = 'http://127.0.0.1:41731';

export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: origin,
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
  },
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 41731 --strictPort',
    url: origin,
    env: { VITE_UI_PARTICLES: 'false', VITE_API_URL: '', VITE_API_SAME_ORIGIN: 'false' },
  },
});
