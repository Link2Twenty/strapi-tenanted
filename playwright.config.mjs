import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  // The tests share one Strapi server and its seeded tenants
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: { locale: 'en-US', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }],
  webServer: {
    command: 'node tests/e2e/server.mjs',
    // Not `url`: on WSL with mirrored networking, checking a closed port hangs
    wait: { stdout: /Strapi started successfully/ },
    timeout: 120_000,
  },
});
