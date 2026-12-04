import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import wasm from 'vite-plugin-wasm';
import {
  loroCrdtBundlerAlias,
  loroCrdtWasmUrlWorkaround,
} from '../../packages/components/vite-wasm-workarounds';
import { emojibaseAssetsPlugin } from '../../packages/components/vite-emojibase-assets';
import { mermaidLazyBoundaryGuardPlugin } from '../../packages/components/vite-mermaid-lazy-boundary-guard';
import {
  isMermaidRuntimeDependency,
  rendererBundleAliasPlugin,
  rendererBundleAliases,
} from '../../packages/components/vite-renderer-bundle-aliases';

function getGitCommitHash(): string {
  try {
    return execSync('git rev-parse HEAD').toString().trim().slice(0, 8);
  } catch {
    return 'unknown';
  }
}

function getAppVersion(): string {
  const manifest = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
    version?: string;
  };
  return manifest.version ?? '0.0.0';
}

function webBootAssets(): Plugin {
  return {
    name: 'lody-web-boot-assets',
    apply: 'build',
    async writeBundle(output, bundle) {
      const entry = Object.values(bundle).find((asset) => asset.type === 'chunk' && asset.isEntry);
      if (!entry || entry.type !== 'chunk' || entry.imports.length !== 0) {
        throw new Error('Web boot must be a self-contained entry');
      }
      const directory = output.dir!;
      const htmlPath = resolve(directory, 'index.html');
      const html = await readFile(htmlPath, 'utf8');
      // The production watchdog must run even when no external asset can load.
      const code = entry.code
        .replace(/import\((['"])\.\/([^'"]+)\1\)/g, 'import("/assets/$2")')
        .replace(/<\/script/gi, '<\\/script');
      const hash = createHash('sha256').update(code).digest('base64');
      const script = /<script type="module"[^>]*src="[^"]+"[^>]*><\/script>/;
      if (!script.test(html)) throw new Error('Missing Web boot script tag');
      await writeFile(
        htmlPath,
        html.replace(script, () => `<script type="module">${code}</script>`)
          .replace("'wasm-unsafe-eval'", `'wasm-unsafe-eval' 'sha256-${hash}'`),
      );
      await rm(resolve(directory, entry.fileName));
      await Promise.all(
        Object.entries(bundle)
          .filter(([name]) => name !== entry.fileName && /^assets\/.*\.(?:js|css|wasm)$/.test(name))
          .map(async ([name]) => {
            const path = resolve(directory, name);
            await writeFile(`${path}.gz`, gzipSync(await readFile(path), { level: 9 }));
          }),
      );
    },
  };
}

export default defineConfig({
  envDir: false,
  envPrefix: '__LodyPublicBuildOnlyPrefix__',
  define: {
    'import.meta.env.VITE_LODY_PLATFORM': JSON.stringify('self-hosted'),
    'import.meta.env.VITE_PREVIEW_PUBLIC_BASE_DOMAIN': JSON.stringify('local.invalid'),
    'import.meta.env.VITE_CONVEX_SITE_URL': JSON.stringify('https://self-hosted.invalid'),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
    __GIT_COMMIT__: JSON.stringify(getGitCommitHash()),
    __APP_VERSION__: JSON.stringify(getAppVersion()),
  },
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'convex'],
    alias: [
      ...loroCrdtBundlerAlias(),
      ...rendererBundleAliases(),
      {
        find: '@lody/components',
        replacement: resolve(__dirname, '../../packages/components/src'),
      },
      {
        find: '@/',
        replacement: `${resolve(__dirname, '../../packages/components/src')}/`,
      },
    ],
  },
  worker: {
    format: 'es',
    plugins: () => [loroCrdtWasmUrlWorkaround(), wasm()],
  },
  optimizeDeps: {
    exclude: ['@loro-dev/streams-crdt', '@loro-dev/streams-crdt/zstd'],
  },
  build: {
    target: 'esnext',
    minify: true,
    cssMinify: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          return isMermaidRuntimeDependency(id) ? 'mermaid-deps' : undefined;
        },
      },
    },
  },
  plugins: [
    tailwindcss(),
    loroCrdtWasmUrlWorkaround(),
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
      routesDirectory: resolve(__dirname, '../../packages/components/src/routes'),
      generatedRouteTree: resolve(__dirname, '../../packages/components/src/routeTree.gen.ts'),
    }),
    react(),
    wasm(),
    emojibaseAssetsPlugin(),
    rendererBundleAliasPlugin(),
    mermaidLazyBoundaryGuardPlugin(),
    webBootAssets(),
  ],
});
