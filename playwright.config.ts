import { defineConfig } from '@playwright/test';

const port = Number(process.env.PORT ?? 4173);
const url = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: url,
    browserName: 'chromium',
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'node demo/serve.ts',
    url,
    env: { ...process.env, PORT: String(port) },
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
