import { defineConfig } from '@playwright/test';
export default defineConfig({
  use: {
    headless: true,
    baseURL: 'http://localhost:7777',
    screenshot: 'on',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:7777',
    reuseExistingServer: false,
    stdout: 'pipe',
    stderr: 'pipe',
  },
  reporter: [['list'], ['html', { open: 'never' }]],
});
