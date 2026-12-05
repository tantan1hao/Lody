import { defineConfig } from 'vitest/config';
import components from './packages/components/vitest.config';

export default defineConfig({
  ...components,
  resolve: { alias: { '@': new URL('./packages/components/src', import.meta.url).pathname } },
  test: {
    ...components.test,
    projects: undefined,
    include: [
      'src/mobile/**/*.test.tsx',
      'packages/components/src/components/mobile/**/*.test.tsx',
    ],
    setupFiles: [new URL('./packages/components/tests/setup.ts', import.meta.url).pathname],
  },
});
