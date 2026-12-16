import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  testIgnore: ['**/.handoff-backup/**', '**/.privacy-fix/**', '**/.real-r2-handoff/**'],
  workers: 1,
  retries: 0,
  timeout: 45_000,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4179',
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(localChrome) ? localChrome : undefined) },
  },
  webServer: {
    command: './node_modules/.bin/tsx e2e/fixture-server.ts',
    url: 'http://127.0.0.1:4179/api/health',
    reuseExistingServer: false,
    timeout: 45_000,
  },
})
