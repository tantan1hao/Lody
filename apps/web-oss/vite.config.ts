import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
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
import { defineBuildInfo, getBuildInfo } from '../../packages/components/vite-build-info';
import { DOWNLOAD_RETRY_KEY } from './src/lib/boot-download-retry-key';

const buildInfo = getBuildInfo();

// Icons shared by the workspace shell, home and sidebar are small enough to
// travel together when HTTP cache is disabled.
const workspaceIcons =
  /\/lucide-react\/dist\/esm\/icons\/(?:arrow-up|arrow-up-right|circle-check|circle-question-mark|clock|folder|hand|laptop|layout-grid|list-todo|message-circle|messages-square|minus|monitor-smartphone|panel-left|user|users|zap)\.js$/;

function webBuildMetadata(): Plugin {
  return {
    name: 'lody-web-build-metadata',
    transformIndexHtml() {
      return [
        { tag: 'meta', attrs: { name: 'lody-version', content: buildInfo.version } },
        { tag: 'meta', attrs: { name: 'lody-commit', content: buildInfo.commit } },
        { tag: 'meta', attrs: { name: 'lody-build-time', content: buildInfo.builtAt } },
      ];
    },
  };
}

function webBootAssets(): Plugin {
  return {
    name: 'lody-web-boot-assets',
    apply: 'build',
    transform(code, id) {
      const wasmFetch = id.endsWith('/loro-crdt/bundler/loro_wasm.js')
        ? 'fetch(module)'
        : id === '/__vite-plugin-wasm-helper'
          ? 'fetch(url)'
          : undefined;
      if (!wasmFetch) return;
      if (!code.includes(wasmFetch)) throw new Error(`Unrecognized Web WASM loader: ${id}`);
      return `const fetchStartupWasm = (source) => {
        const bytes = globalThis.__lodyStartupWasm?.get(new URL(source, document.baseURI).href);
        return bytes
          ? bytes.then((body) => new Response(body, { headers: { 'Content-Type': 'application/wasm' } }))
          : fetch(source);
      };\n${code.replace(wasmFetch, 'fetchStartupWasm' + wasmFetch.slice('fetch'.length))}`;
    },
    async writeBundle(output, bundle) {
      const entry = Object.values(bundle).find((asset) => asset.type === 'chunk' && asset.isEntry);
      if (!entry || entry.type !== 'chunk' || entry.imports.length !== 0) {
        throw new Error('Web boot must be a self-contained entry');
      }
      if (entry.dynamicImports.length !== 1) {
        throw new Error('Web boot must dynamically import exactly one application entry');
      }
      const app = bundle[entry.dynamicImports[0]];
      if (!app || app.type !== 'chunk') throw new Error('Missing Web application entry');
      const assets = new Set<string>();
      function addScript(name: string) {
        const chunk = bundle[name];
        if (chunk?.type !== 'chunk' || chunk === entry || assets.has(name)) return;
        const diagramRuntime = Object.keys(chunk.modules).find(
          (id) => isMermaidRuntimeDependency(id) || id.includes('/node_modules/mermaid/')
        );
        if (diagramRuntime) {
          throw new Error(
            `Mermaid runtime is in the Web startup graph: ${name} (${diagramRuntime})`
          );
        }
        assets.add(name);
        chunk.imports.forEach(addScript);
        chunk.viteMetadata?.importedCss.forEach((file) => assets.add(file));
      }
      addScript(app.fileName);
      for (const prefix of ['loro_wasm_bg-', 'flock_wasm_bg-']) {
        const name = Object.keys(bundle).find(
          (file) => file.startsWith(`assets/${prefix}`) && file.endsWith('.wasm')
        );
        if (!name) throw new Error(`Missing Web startup asset ${prefix}`);
        assets.add(name);
      }
      const preloads = Array.from(
        assets,
        (name) =>
          `<link rel="preload" as="fetch" crossorigin href="/${name}" data-lody-boot${name.endsWith('.wasm') ? ' data-lody-boot-wasm' : ''}>`
      ).join('\n    ');
      const directory = output.dir!;
      const htmlPath = resolve(directory, 'index.html');
      const html = await readFile(htmlPath, 'utf8');
      // The production watchdog must run even when no external asset can load.
      const entryUrl = JSON.stringify('/' + app.fileName);
      const startupCode = entry.code.replace(
        /import\((['"])\.\/([^'"]+)\1\)/g,
        `(lodyEntryRetry ? import(${entryUrl}+lodyEntryRetry) : import(${entryUrl}))`
      );
      // After a normal reload failed, bypass WebKit's cached failure. Keep the
      // modulepreload and import URLs identical so they share the successful fetch.
      const retrySuffix =
        `const lodyEntryRetry=(()=>{try{return Number(sessionStorage.getItem(${JSON.stringify(DOWNLOAD_RETRY_KEY)}))>1?` +
        '"?lody-retry=2":""}catch{return ""}})();';
      // Lazy chunks can import shared exports from the main chunk. Map those
      // imports to the same retry URL before starting the module graph.
      const entryImportMap = JSON.stringify({
        imports: { ['/' + app.fileName]: '/' + app.fileName + '?lody-retry=2' },
      });
      const installEntryImportMap =
        'if(lodyEntryRetry){const map=document.createElement("script");map.type="importmap";' +
        `map.textContent=${JSON.stringify(entryImportMap)};document.head.append(map);}`;
      const code = (retrySuffix + installEntryImportMap + startupCode)
        .replaceAll(
          JSON.stringify(app.fileName),
          `(${JSON.stringify(app.fileName)}+lodyEntryRetry)`
        )
        .replace(/<\/script/gi, '<\\/script');
      const hash = createHash('sha256').update(code).digest('base64');
      const importMapHash = createHash('sha256').update(entryImportMap).digest('base64');
      const script = /<script type="module"[^>]*src="[^"]+"[^>]*><\/script>/;
      if (!script.test(html)) throw new Error('Missing Web boot script tag');
      await writeFile(
        htmlPath,
        html
          .replace(script, () => `<script type="module">${code}</script>`)
          // Keep asset hints inert until the inline boot confirms a session.
          .replace(
            '</head>',
            () => `    <template id="boot-assets">\n    ${preloads}\n    </template>\n  </head>`
          )
          .replace(
            "'wasm-unsafe-eval'",
            `'wasm-unsafe-eval' 'sha256-${hash}' 'sha256-${importMapHash}'`
          )
      );
      await Promise.all(
        Object.entries(bundle)
          .filter(([name]) => /^assets\/.*\.(?:js|css|wasm)$/.test(name))
          .map(async ([name]) => {
            const path = resolve(directory, name);
            await writeFile(`${path}.gz`, gzipSync(await readFile(path), { level: 9 }));
          })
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
    ...defineBuildInfo(buildInfo),
  },
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'convex'],
    alias: [
      ...loroCrdtBundlerAlias(),
      ...rendererBundleAliases(),
      {
        find: /^posthog-js$/,
        replacement: resolve(__dirname, 'src/lib/disabled-posthog.ts'),
      },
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
    // The icon catalog resolves URLs eagerly; let the browser fetch only icons it renders.
    assetsInlineLimit: (file) =>
      /\/components\/icons\/file-icons\/[^?]+\.svg$/.test(file) ? false : undefined,
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (isMermaidRuntimeDependency(id)) return 'mermaid-deps';
          if (workspaceIcons.test(id)) return 'workspace-icons';
          return undefined;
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
    webBuildMetadata(),
    webBootAssets(),
  ],
});
