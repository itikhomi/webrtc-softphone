import { defineConfig, devices } from '@playwright/test'

/**
 * End-to-end tests.
 * - demo.spec.js — the demo on the built-in simulator (no PBX): always runs.
 * - asterisk.spec.js — two softphones against a real Asterisk in Docker (e2e/asterisk): runs when E2E_ASTERISK=1.
 * Browser: bundled Chromium (`npx playwright install chromium`), or a system one with PW_CHANNEL=chrome | msedge.
 */
const channel = process.env.PW_CHANNEL || undefined
const PORT = Number(process.env.DEMO_PORT || 4173)

export default defineConfig({
  testDir: '.',
  outputDir: '../test-results/e2e',
  timeout: 60_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    permissions: ['microphone'],
    launchOptions: {
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], ...(channel ? { channel } : {}) } }],
  webServer: {
    command: `npm run build -w webrtc-softphone-demo && npx vite preview demo --port ${PORT} --strictPort --host 127.0.0.1`,
    cwd: '..',
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
})
