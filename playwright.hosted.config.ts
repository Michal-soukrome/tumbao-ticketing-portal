import { defineConfig, devices } from '@playwright/test'

// Gate test against the HOSTED project, serving a production build locally (`vite preview`).
// Needs PRELAUNCH_PASSWORD and VITE_SUPABASE_* in the environment; see tests/e2e-hosted/prelaunch-gate.spec.ts.
export default defineConfig({
  testDir: './tests/e2e-hosted',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:4174' },
  webServer: { command: 'npx vite preview --host 127.0.0.1 --port 4174 --strictPort', url: 'http://127.0.0.1:4174', reuseExistingServer: false },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'] } }],
})
