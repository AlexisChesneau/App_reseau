import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { offlineServiceWorker } from './scripts/sw-plugin.ts';

export default defineConfig({
  base: './',
  plugins: [react(), offlineServiceWorker()],
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
