import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import topLevelAwait from 'vite-plugin-top-level-await';
import wasm from 'vite-plugin-wasm';
import { loroCrdtWasmUrlWorkaround, VITEST_INLINE_WASM_DEPS } from './vite-wasm-workarounds';

const serialTests = [
  'tests/agent-config-dialog.test.tsx',
  'tests/boot-timeout-retry.test.tsx',
  'tests/mobile-glass-drawer.test.tsx',
  'tests/perf-sidebar-virtualization.test.ts',
  'tests/session-wf-intervene.test.ts',
];

const testWasm = wasm();
const loadWasm = testWasm.load;
if (typeof loadWasm !== 'function') throw new Error('Expected a callable Vite WASM load hook');
// Inline real WASM bytes for both Vitest projects, including jsdom's web transform.
testWasm.load = function (id, options) {
  return loadWasm.call(this, id, { ...options, ssr: true });
};

export default defineConfig({
  define: {
    'import.meta.env.VITE_PREVIEW_PUBLIC_BASE_DOMAIN': JSON.stringify('mylody.app'),
  },
  resolve: {
    alias: {
      'acp-extension-core': fileURLToPath(
        new URL('../acp-extension-core/src/index.ts', import.meta.url)
      ),
    },
    // This checkout can load two React copies (this package and @lody/platform).
    // JiangongView then sees a null context. One copy keeps the board tests real.
    dedupe: ['react', 'react-dom'],
  },
  plugins: [loroCrdtWasmUrlWorkaround(), tsconfigPaths(), testWasm, topLevelAwait()],
  test: {
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    // Keep diagnostics from failing tests while avoiding the substantial I/O
    // produced by expected logs from hundreds of passing files.
    silent: 'passed-only',
    // This suite has hundreds of small files whose transform/collection cost dominates
    // their assertions. Eight local workers cut a representative full run from 94s to
    // 37s. The root test:ci command still passes --maxWorkers=2 for CI-sized hosts.
    pool: 'threads',
    maxWorkers: 8,
    projects: [
      {
        extends: true,
        test: {
          name: 'components',
          // Include source-adjacent tests as well as the standard test directory.
          include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx', 'src/**/*.test.ts', 'src/**/*.test.tsx'],
          exclude: [...configDefaults.exclude, ...serialTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'components-serial',
          include: serialTests,
          // One file at a time, each in its own fork. A shared thread keeps
          // jsdom globals such as matchMedia from the previous file.
          pool: 'forks',
          fileParallelism: false,
          poolOptions: {
            forks: { maxForks: 1, minForks: 1, isolate: true },
          },
          sequence: { concurrent: false, groupOrder: 1 },
          testTimeout: 90_000,
        },
      },
    ],
    server: {
      deps: {
        inline: VITEST_INLINE_WASM_DEPS,
      },
    },
  },
});
