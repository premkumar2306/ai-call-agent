import { defineConfig } from 'vitest/config';

// The noise lab (npm run noise:lab): not part of `npm test`; needs espeak-ng.
export default defineConfig({
  test: {
    include: ['test/noise-lab/*.run.ts'],
    alias: { 'cloudflare:workers': new URL('../stubs/cloudflare-workers.ts', import.meta.url).pathname },
    testTimeout: 3_600_000,
  },
});
