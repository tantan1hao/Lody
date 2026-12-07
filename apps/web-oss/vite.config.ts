import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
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

function webLocaleResources(): Plugin {
  const moduleId = resolve(__dirname, '../../packages/components/src/i18n/base-translations.ts');
  const localePaths = ['en', 'zh_CN'].map((locale) =>
    resolve(__dirname, `../../locales/${locale}.json`)
  );
  return {
    name: 'lody-web-locale-resources',
    apply: 'build',
    enforce: 'pre',
    async load(id) {
      if (id !== moduleId) return;
      localePaths.forEach((file) => this.addWatchFile(file));
      const catalogs = await Promise.all(
        localePaths.map(async (file) => JSON.parse(await readFile(file, 'utf8')))
      );
      if (
        catalogs.some((catalog) =>
          Object.values(catalog).some((value) => typeof value !== 'string')
        )
      ) {
        return;
      }
      // Share one key list on the wire. Expand both complete catalogs before
      // i18next initializes so missing keys and fallback rules keep working.
      const keys = [...new Set(catalogs.flatMap((catalog) => Object.keys(catalog)))];
      const [en, zh] = catalogs.map((catalog) =>
        keys.map((key) => (Object.hasOwn(catalog, key) ? catalog[key] : null))
      );
      return `
const keys = ${JSON.stringify(keys)};
function unpack(values) {
  return Object.fromEntries(keys.flatMap((key, index) =>
    values[index] === null ? [] : [[key, values[index]]]
  ));
}
export const en = unpack(${JSON.stringify(en)});
export const zhCN = unpack(${JSON.stringify(zh)});
`;
    },
  };
}

// The upstream Flock binary embeds a debug-only name section. Keep all
// executable sections and toolchain metadata byte for byte.
function stripFlockWasmNames(bytes: Buffer): Buffer {
  const cursor = { offset: 8 };
  const readSize = () => {
    let size = 0;
    for (let shift = 0; shift < 35 && cursor.offset < bytes.length; shift += 7) {
      const digit = bytes[cursor.offset++];
      size += (digit & 0x7f) * 2 ** shift;
      if ((digit & 0x80) === 0) return size;
    }
    throw new Error('Invalid Flock WASM section size');
  };
  if (bytes.subarray(0, 8).toString('hex') !== '0061736d01000000') {
    throw new Error('Invalid Flock WASM header');
  }
  const sections = [bytes.subarray(0, cursor.offset)];
  while (cursor.offset < bytes.length) {
    const start = cursor.offset;
    const section = bytes[cursor.offset++];
    const length = readSize();
    const end = cursor.offset + length;
    if (end > bytes.length) throw new Error('Truncated Flock WASM section');
    if (section === 0) {
      const nameLength = readSize();
      if (cursor.offset + nameLength > end) throw new Error('Invalid Flock WASM custom section');
      if (bytes.toString('utf8', cursor.offset, cursor.offset + nameLength) === 'name') {
        cursor.offset = end;
        continue;
      }
    }
    sections.push(bytes.subarray(start, end));
    cursor.offset = end;
  }
  return Buffer.concat(sections);
}

const deferredEntries = {
  'chat-landing': ['components/chat/chat-landing.tsx', 'ChatLanding'],
  'mobile-chat-list-entry': ['components/mobile/mobile-chat-list-entry.ts', 'MobileChatList'],
  'workspace-machine-rpc': [
    'providers/workspace-machine-rpc.ts',
    'LORO_STREAMS_RPC_RETENTION_SECONDS',
    'LoroStreamsLiveModePolicy',
    'LoroStreamsMachineRpcClient',
    'LoroStreamsRpcResponseDispatcher',
    'createLoroStreamsJsonStreamClient',
  ],
  'workspace-document-mirrors': [
    'providers/workspace-document-mirrors.ts',
    'Mirror',
    'sessionDocSchema',
    'previewVisualCommentDocSchema',
    'taskDocSchema',
  ],
  'session-detail': ['components/sessions/session-detail.tsx', 'default'],
};

function hasDeferredExports(
  chunk: { code: string; exports: string[]; name: string },
  required: string[]
): boolean {
  if (required.every((name) => chunk.exports.includes(name))) return true;
  if (chunk.name !== 'mobile-chat-list-entry') return false;

  // Rollup can merge the list with other modules and export its frozen
  // namespace under an alias. Vite's normal dynamic import selects that alias.
  const namespaces = chunk.code.matchAll(
    /(?:const|let|var) ([$\w]+)=Object\.freeze\(Object\.defineProperty\(\{__proto__:null,([^}]+)\},Symbol\.toStringTag,/g
  );
  const exports = chunk.code.match(/\bexport\{([^}]+)\}/)?.[1].split(',') ?? [];
  return Array.from(namespaces).some(
    ([, binding, fields]) =>
      exports.some((bindingExport) => bindingExport.split(' as ')[0] === binding) &&
      required.every((name) => fields.split(',').some((field) => field.startsWith(name + ':')))
  );
}

function webBootAssets(): Plugin {
  return {
    name: 'lody-web-boot-assets',
    apply: 'build',
    enforce: 'pre',
    async load(id) {
      const suffix = '?url';
      if (!id.endsWith('/@loro-dev/flock-wasm/bundler/flock_wasm_bg.wasm' + suffix)) return;
      const source = stripFlockWasmNames(await readFile(id.slice(0, -suffix.length)));
      const asset = this.emitFile({ type: 'asset', name: 'flock_wasm_bg.wasm', source });
      return `export default import.meta.ROLLUP_FILE_URL_${asset};`;
    },
    transform(code, id) {
      if (id === '\0vite/preload-helper.js') {
        const check = [
          'if (dep in seen) return;',
          'seen[dep] = true;',
          'const isCss = dep.endsWith(".css");',
          'if (isCss) {\n          return new Promise(',
        ];
        if (check.some((marker) => !code.includes(marker))) {
          throw new Error('Unrecognized Vite preload helper');
        }
        return (
          code
            .replace(check[0], 'if (dep in seen) return seen[dep];')
            .replace(check[1], 'seen[dep] = undefined;')
            // Store the stylesheet promise at the original key used by the
            // deduplication check, including any failed download.
            .replace(
              check[2],
              check[2] + ' const key = dep; dep += globalThis.__lodyDeferredAssetSuffix || "";'
            )
            .replace(check[3], 'if (isCss) {\n          return seen[key] = new Promise(')
        );
      }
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
      function addScript(name: string, target: Set<string>) {
        const chunk = bundle[name];
        if (chunk?.type !== 'chunk' || chunk === entry || target.has(name)) return;
        const diagramRuntime = Object.keys(chunk.modules).find(
          (id) => isMermaidRuntimeDependency(id) || id.includes('/node_modules/mermaid/')
        );
        if (diagramRuntime) {
          throw new Error(
            `Mermaid runtime is in the Web startup graph: ${name} (${diagramRuntime})`
          );
        }
        target.add(name);
        chunk.imports.forEach((file) => addScript(file, target));
        chunk.viteMetadata?.importedCss.forEach((file) => target.add(file));
      }
      addScript(app.fileName, assets);
      for (const prefix of ['loro_wasm_bg-', 'flock_wasm_bg-']) {
        const name = Object.keys(bundle).find(
          (file) => file.startsWith(`assets/${prefix}`) && file.endsWith('.wasm')
        );
        if (!name) throw new Error(`Missing Web startup asset ${prefix}`);
        assets.add(name);
      }
      const homeModules = new Set<string>();
      for (const route of ['_auth', 'chat', 'mobile-workspace-stack']) {
        const chunk = Object.values(bundle).find(
          (asset) => asset.type === 'chunk' && asset.name === route
        );
        if (!chunk) throw new Error(`Missing Web home module: ${route}`);
        addScript(chunk.fileName, homeModules);
      }
      const preloads = Array.from(
        assets,
        (name) =>
          `<link rel="preload" as="fetch" crossorigin href="/${name}" data-lody-boot${name.endsWith('.wasm') ? ' data-lody-boot-wasm' : ''}>`
      );
      for (const name of homeModules) {
        if (!assets.has(name)) {
          const rel = name.endsWith('.css') ? 'stylesheet' : 'modulepreload';
          preloads.push(`<link rel="${rel}" crossorigin href="/${name}" data-lody-home>`);
        }
      }
      const workspaceIcon = Object.keys(bundle).find((file) =>
        /^assets\/lody-icon-.+\.webp$/.test(file)
      );
      if (workspaceIcon) {
        preloads.push(`<link rel="preload" as="image" href="/${workspaceIcon}" data-lody-home>`);
      }
      for (const [name, [source, ...required]] of Object.entries(deferredEntries)) {
        const chunk = Object.values(bundle).find(
          (asset) => asset.type === 'chunk' && asset.name === name
        );
        const module = this.getModuleInfo(
          resolve(__dirname, '../../packages/components/src', source)
        );
        if (
          required.some((key) => !module?.exports?.includes(key)) ||
          chunk?.type !== 'chunk' ||
          !hasDeferredExports(chunk, required)
        ) {
          throw new Error(`Web deferred module ${name} must export ${required.join(', ')}`);
        }
        preloads.push(`<span data-module="${name}" data-src="/${chunk.fileName}"></span>`);
      }
      const recoveryMap = JSON.stringify({
        imports: Object.fromEntries(
          Object.values(bundle)
            .filter((asset) => asset.type === 'chunk' && asset !== entry)
            .map(({ fileName }) => ['/' + fileName, '/' + fileName + '?lody-deferred-retry=1'])
        ),
      });
      const recoveryHash = createHash('sha256').update(recoveryMap).digest('base64');
      // The release smoke scans HTML for .js and .css path prefixes.
      // Serve the import map as text so its path cannot be mistaken for a script.
      const recoveryName =
        'assets/lody-deferred-imports-' +
        createHash('sha256').update(recoveryMap).digest('hex').slice(0, 12) +
        '.txt';
      preloads.push(`<span data-deferred-recovery="/${recoveryName}"></span>`);
      const directory = output.dir!;
      await Promise.all([
        writeFile(resolve(directory, recoveryName), recoveryMap),
        writeFile(resolve(directory, recoveryName + '.gz'), gzipSync(recoveryMap)),
      ]);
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
            () =>
              `    <template id="boot-assets">\n    ${preloads.join('\n    ')}\n    </template>\n  </head>`
          )
          .replace(
            "'wasm-unsafe-eval'",
            `'wasm-unsafe-eval' 'sha256-${hash}' 'sha256-${importMapHash}' 'sha256-${recoveryHash}'`
          )
      );
      const compressedAssets = Object.keys(bundle)
        .filter((name) => /^assets\/.*\.(?:js|css|wasm)$/.test(name))
        .map((name) => resolve(directory, name));
      await Promise.all(
        compressedAssets.map(async (path) => {
          await writeFile(`${path}.gz`, gzipSync(await readFile(path), { level: 9 }));
        })
      );

      // Bound the peak memory of quality 11 and time only the added build work.
      const started = performance.now();
      for (const path of [resolve(directory, recoveryName), ...compressedAssets]) {
        const bytes = await readFile(path);
        await writeFile(
          `${path}.br`,
          brotliCompressSync(bytes, {
            params: {
              [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_GENERIC,
              [zlib.BROTLI_PARAM_QUALITY]: 11,
              [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length,
            },
          })
        );
      }
      const buildExtra = (performance.now() - started) / 1000;
      this.info(`Brotli sidecars: ${buildExtra.toFixed(2)} s`);
      if (process.env.FLOW_SCRATCH) {
        await writeFile(
          resolve(process.env.FLOW_SCRATCH, 'web-brotli-build.json'),
          JSON.stringify({ ...buildInfo, build_extra_s: buildExtra })
        );
      }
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
    webLocaleResources(),
    webBootAssets(),
  ],
});
