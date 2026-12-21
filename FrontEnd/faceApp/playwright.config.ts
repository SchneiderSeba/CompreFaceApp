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
    command: 'npm run dev -- --host 127.0.0.1 --port 41731 --strictPort',
    url: origin,
    env: { VITE_UI_PARTICLES: 'false' },
  },
});
