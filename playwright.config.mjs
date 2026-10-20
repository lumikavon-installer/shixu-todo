import { defineConfig } from '@playwright/test';

// Real-browser acceptance suite. The captured execution environment blocks Chromium's
// AF_UNIX process socket; run this on a supported desktop/CI host to finish visual QA.
export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.browser.spec.mjs',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['json', { outputFile: 'evidence/playwright-results.json' }]],
  outputDir: 'evidence/playwright-artifacts',
  use: {
    baseURL: process.env.SHIXU_BASE_URL || 'http://127.0.0.1:1420',
    headless: true,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'UTC',
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    ...(process.env.CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } } : {}),
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 1420',
    url: 'http://127.0.0.1:1420',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
