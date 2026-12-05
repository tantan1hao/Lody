import path from 'node:path';
import { defineConfig } from 'vitest/config';
import topLevelAwait from 'vite-plugin-top-level-await';
import wasm from 'vite-plugin-wasm';

const e2e = process.env.LODY_E2E === '1';
const serialPerformanceTests = [
  'tests/perf-lightweight-pointer.test.ts',
  'tests/perf-streams-and-compaction.test.ts',
];

export default defineConfig({
  plugins: [wasm(), topLevelAwait()],
  resolve: {
    alias: {
      // Mirror vite.config.ts: the analytics poster imports package.json via `@/pkg`.
      '@/pkg': path.resolve(__dirname, 'package.json'),
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    include: e2e ? ['tests/**/*.e2e.test.ts'] : [],
    exclude: [],
    projects: e2e
      ? undefined
      : [
          {
            extends: true,
            test: {
              name: 'cli',
              include: ['src/__tests__/**/*.ts', 'src/**/*.{test,spec}.ts', 'tests/**/*.test.ts'],
              exclude: ['tests/**/*.e2e.test.ts', ...serialPerformanceTests],
            },
          },
          {
            extends: true,
            test: {
              name: 'cli-performance',
              include: serialPerformanceTests,
              pool: 'forks',
              poolOptions: { forks: { singleFork: true } },
              sequence: { groupOrder: 1 },
            },
          },
        ],
    // Passing tests intentionally exercise noisy runtime paths. Preserve their
    // output on failure without streaming it during every successful run.
    silent: 'passed-only',
    server: {
      deps: {
        inline: ['loro-mirror', '@loro-dev/flock-wasm'],
      },
    },
    poolOptions: {
      forks: {
        execArgv: ['--experimental-wasm-modules'],
      },
      threads: {
        execArgv: ['--experimental-wasm-modules'],
      },
    },
    environment: 'node',
    testTimeout: 30000,
    coverage: {
      provider: 'v8',
      reportsDirectory: 'coverage',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.d.ts',
        'src/**/*.test.ts',
        'src/**/*.spec.ts',
        'src/index.ts',
      ],
    },
  },
});
