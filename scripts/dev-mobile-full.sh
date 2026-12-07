#!/usr/bin/env bash
# Start the real web-oss entry for phone acceptance (home, main brain, 监工).
# Ports: WF_PORT_BASE for Web and the next port for Streams, or two free loopback ports.
# LODY_DEV_STREAMS_URL reuses an existing loopback Streams origin.
# LODY_DEV_LORO_BIN selects the loro CLI. LODY_DEV_CLIENT_ENTRY selects the built CLI.
# LODY_DEV_ATTACH_CLIENT=1 leaves client startup to the caller.
# LODY_DEV_DIST_DIR serves an existing Web OSS build instead of Vite dev.
# Board: LODY_BOARD_JSON, else $HOME/wf-lody/board.json, else a built-in sample.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${WF_PORT_BASE:-}"
if [[ -z "$PORT" ]]; then
  PORT="$(node -e 'const net=require("net"); const s=net.createServer(); s.listen(0,"127.0.0.1",()=>{ const address=s.address(); console.log(typeof address==="object"&&address?address.port:""); s.close(); });')"
fi
if [[ -z "$PORT" || ! "$PORT" =~ ^[0-9]+$ ]]; then
  echo "Could not choose a local port." >&2
  exit 1
fi

BOARD_PATH="${LODY_BOARD_JSON:-}"
if [[ -z "$BOARD_PATH" && -n "${HOME:-}" && -f "${HOME}/wf-lody/board.json" ]]; then
  BOARD_PATH="${HOME}/wf-lody/board.json"
fi
if [[ -n "$BOARD_PATH" && ! -f "$BOARD_PATH" ]]; then
  echo "Board file not found: $BOARD_PATH" >&2
  exit 1
fi

RUN_DIR="$(mktemp -d "/tmp/lody-dev-mobile-full.XXXXXX")"
cleanup() {
  local status=$?
  rm -rf "$RUN_DIR"
  exit "$status"
}
trap cleanup EXIT INT TERM

cat >"$RUN_DIR/start.mjs" <<'EOF'
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';

const webOss = process.env.WEB_OSS_DIR;
const port = Number(process.env.LODY_DEV_PORT);
const origin = `http://127.0.0.1:${port}`;
const boardPath = process.env.LODY_BOARD_PATH || '';
const runDir = process.env.LODY_DEV_RUN_DIR;
const distDir = process.env.LODY_DEV_DIST_DIR;
const assetEncoding = process.env.LODY_DEV_ASSET_ENCODING;
const streams = new URL(process.env.LODY_DEV_STREAMS_URL || `http://127.0.0.1:${process.env.LODY_DEV_STREAMS_PORT}`);
if (streams.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(streams.hostname) ||
    streams.username || streams.password || streams.pathname !== '/' || streams.search || streams.hash) {
  throw new Error('LODY_DEV_STREAMS_URL must be a loopback HTTP origin');
}

const require = createRequire(pathToFileURL(path.join(webOss, 'package.json')));
const vite = await import(pathToFileURL(require.resolve('vite')).href);

function boardBody() {
  if (!boardPath) {
    return JSON.stringify({
      wfBoard: {
        at: 0,
        cards: [
          {
            card: 'sample-marked-card',
            project: 'sample',
            owner: 'sample',
            title: 'sample-marked-card',
            status: 'running',
            tone: 'run',
            updatedAt: Math.floor(Date.now() / 1000),
          },
        ],
        holds: [{ project: 'held-sample', why: 'sample hold' }],
      },
    });
  }
  const parsed = JSON.parse(readFileSync(boardPath, 'utf8'));
  // The Streams-only browser fixture supplies its own machine metadata.
  if (parsed === null && process.env.LODY_DEV_ATTACH_CLIENT === '1') return 'null';
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Board file must be a JSON object');
  }
  return JSON.stringify(parsed);
}

const boardJson = boardBody();
const ossJson = JSON.stringify({
  version: 1,
  controlOrigin: origin,
  workspace: { id: 'lw_local', slug: 'local', name: 'Lody' },
  user: { id: 'local:owner', name: 'Owner' },
  ntfy: { baseUrl: 'https://127.0.0.1:8093', topic: 'lody-oss' },
  downloads: {
    pageUrl: 'https://127.0.0.1/lody-oss/',
    macArm64Url: 'https://127.0.0.1/lody-oss/LodyOSS.dmg',
    windowsX64Url: 'https://127.0.0.1/lody-oss/LodyOSS.exe',
  },
  releaseManifestUrl: 'https://127.0.0.1/lody-oss/release.json',
});

function sendJson(res, body) {
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

function acceptsEncoding(req, encoding) {
  return (req.headers['accept-encoding'] ?? '').split(',').some((item) => {
    const [name, ...params] = item.trim().toLowerCase().split(';');
    return name.trim() === encoding && !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
  });
}

function configureFixtures(server) {
  server.middlewares.use(async (req, res, next) => {
    const url = req.url?.split('?')[0];
    if (url === '/.well-known/lody-oss.json') {
      // Acceptance can slow only this 1 KB probe. 190 KB/s does not, by itself,
      // push it past the slow-network threshold.
      const delayFile = process.env.LODY_DEV_PROBE_DELAY_FILE;
      let extraDelay = 0;
      if (delayFile) {
        try {
          const ms = Number(readFileSync(delayFile, 'utf8'));
          if (ms > 0) extraDelay = ms;
        } catch {
          // No file yet: answer immediately.
        }
      }
      if (extraDelay > 0) await delay(extraDelay);
      sendJson(res, ossJson);
      return;
    }
    if (url === '/.well-known/lody-board.json') {
      sendJson(res, boardJson);
      return;
    }
    // LODY_DEV_FAKE_AUTH=1: serve a static better-auth session so self-hosted
    // web builds can use their machine RPC plane against this fixture (checks
    // like bg-tasks-verify need real file-preview round trips).
    if (url === '/api/auth/get-session' && req.method === 'GET' && process.env.LODY_DEV_FAKE_AUTH === '1') {
      sendJson(res, JSON.stringify({
        session: {
          id: 'local-dev-session',
          token: 'lody-oss',
          userId: 'local:owner',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
        user: {
          id: 'local:owner',
          name: 'Owner',
          email: 'owner@local.invalid',
          emailVerified: true,
        },
      }));
      return;
    }
    if (url === '/session/status' && req.method === 'GET') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end('ok');
      return;
    }
    // Vite preview's dynamic compression excludes WASM. Serve the same
    // precompressed assets that nginx uses for the production Web build.
    const asset = distDir && /^\/assets\/[\w.-]+\.(js|css|wasm|txt)$/.exec(url ?? '');
    if (asset && req.method === 'GET' && (asset[1] !== 'txt' || assetEncoding)) {
      const contentTypes = {
        js: 'text/javascript', css: 'text/css', wasm: 'application/wasm', txt: 'text/plain',
      };
      const original = path.join(distDir, asset[0]);
      const candidates = [];
      if (assetEncoding === 'brotli' && acceptsEncoding(req, 'br')) {
        candidates.push({ encoding: 'br', file: original + '.br' });
      }
      if (acceptsEncoding(req, 'gzip')) {
        candidates.push(assetEncoding === 'gzip-dynamic'
          ? { encoding: 'gzip', file: original, compress: true }
          : { encoding: 'gzip', file: original + '.gz' });
      }
      for (const { encoding, file, compress } of candidates) {
        try {
          const { size } = await stat(file);
          res.writeHead(200, {
            'content-type': contentTypes[asset[1]],
            'content-encoding': encoding,
            ...(compress ? {} : { 'content-length': size }),
            'cache-control': 'public, max-age=31536000, immutable',
            'access-control-allow-origin': '*',
            vary: 'Accept-Encoding',
          });
          const input = createReadStream(file);
          if (compress) pipeline(input, createGzip({ level: 6 }), res, () => {});
          else pipeline(input, res, () => {});
          return;
        } catch (error) {
          if (error.code !== 'ENOENT') return next(error);
        }
      }
    }
    next();
  });
}

const plugin = {
  name: 'lody-dev-mobile-full',
  configureServer: configureFixtures,
  configurePreviewServer: configureFixtures,
};

const loaded = distDir ? null : await vite.loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  path.join(webOss, 'vite.config.ts')
);
if (!distDir && !loaded) throw new Error('Could not load the web-oss Vite config');
const config = loaded?.config ?? { build: { outDir: distDir } };
config.configFile = false;
const serverOptions = {
  ...config.server,
  host: '127.0.0.1',
  port,
  strictPort: true,
  proxy: {
    ...config.server?.proxy,
    '/ds/': { target: streams.origin, changeOrigin: true },
  },
};
config.server = serverOptions;
if (distDir) config.preview = serverOptions;
config.plugins = [...(config.plugins ?? []), plugin];

const children = new Set();
let server;
let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  const exits = [...children].map((child) => new Promise((resolve) => {
    child.once('close', resolve);
    child.kill('SIGTERM');
  }));
  await Promise.all([server?.close().catch(() => {}), ...exits]);
  process.exit(code);
}

function start(name, binary, args, env = process.env) {
  const child = spawn(binary, args, { env, stdio: ['ignore', 'inherit', 'inherit'] });
  children.add(child);
  child.once('close', (code, signal) => {
    children.delete(child);
    if (closing) return;
    console.error(`${name} exited (${code ?? signal})`);
    void shutdown(1);
  });
  child.once('error', (error) => {
    console.error(`${name} could not start: ${error.message}`);
  });
}

async function putStream(base, streamPath) {
  const response = await fetch(`${base}/ds/${streamPath}`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' },
    signal: AbortSignal.timeout(2000),
  });
  await response.body?.cancel();
  return response.status;
}

process.on('SIGINT', () => void shutdown(130));
process.on('SIGTERM', () => void shutdown(143));
try {
  if (!process.env.LODY_DEV_STREAMS_URL) {
    start('Streams', process.env.LODY_DEV_LORO_BIN, [
      'dev', '--db-path', path.join(runDir, 'streams.sqlite'),
      '--host', '127.0.0.1', '--port', streams.port, '--protocol', 'http1',
    ]);
  }
  const probe = `wf-startup-${randomUUID()}`;
  const deadline = Date.now() + 12_000;
  for (;;) {
    let status;
    try {
      status = await putStream(streams.origin, 'lody');
    } catch (error) {
      if (Date.now() >= deadline) throw new Error(`Streams did not start at ${streams.origin}`, { cause: error });
      await delay(150);
      continue;
    }
    if (status < 200 || status >= 300) throw new Error(`Streams startup probe returned HTTP ${status}`);
    break;
  }
  if (distDir) {
    server = await vite.preview(config);
  } else {
    server = await vite.createServer(config);
    await server.listen();
  }
  const session = await fetch(`${origin}/session/status`, {
    redirect: 'error', signal: AbortSignal.timeout(2000),
  });
  await session.body?.cancel();
  if (!session.ok || !/^text\/plain(?:;|$)/i.test(session.headers.get('content-type') ?? '')) {
    throw new Error(`Invalid Web session status response (${session.status})`);
  }
  const status = await putStream(origin, `lody/${probe}`);
  if (status < 200 || status >= 300) throw new Error(`PUT /ds/lody/${probe} via Web returned HTTP ${status}`);
  console.log(`Streams proxy startup check: PUT /ds/lody/${probe} returned HTTP ${status}`);

  if (process.env.LODY_DEV_ATTACH_CLIENT !== '1') {
    start('Lody client', process.execPath, [
      process.env.LODY_DEV_CLIENT_ENTRY, 'start', '--machine-name', 'Lody mobile acceptance',
    ], {
      ...process.env,
      LODY_PLATFORM: 'self-hosted',
      LODY_OSS_CONTROL_URL: origin,
      LODY_DATA_DIR: path.join(runDir, 'lody'),
    });
  }
  console.log(`mobile full entry: ${origin}`);
  if (process.env.LODY_DEV_ATTACH_CLIENT !== '1') {
    console.log(`Lody client data dir: ${path.join(runDir, 'lody')}`);
  }
  console.log(`board: ${boardPath || 'sample'}`);
} catch (error) {
  console.error(error);
  await shutdown(1);
}
EOF

if [[ -z "${LODY_DEV_STREAMS_URL:-}" ]]; then
  if [[ -n "${WF_PORT_BASE:-}" ]]; then
    STREAMS_PORT="$((10#$PORT + 1))"
  else
    STREAMS_PORT="$(node -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{ console.log(s.address().port); s.close(); });')"
  fi
  LODY_DEV_LORO_BIN="${LODY_DEV_LORO_BIN:-$(command -v loro || true)}"
  if [[ -z "$LODY_DEV_LORO_BIN" ]]; then
    LODY_DEV_LORO_BIN="$(npm exec --yes --fetch-retries=0 --package=@loro-dev/loro-cli@0.6.0 -- which loro)"
  fi
  export LODY_DEV_LORO_BIN
fi

export LODY_DEV_CLIENT_ENTRY="${LODY_DEV_CLIENT_ENTRY:-$ROOT/apps/cli/dist-dev/index.js}"
if [[ "${LODY_DEV_ATTACH_CLIENT:-0}" != 1 && ! -f "$LODY_DEV_CLIENT_ENTRY" ]]; then
  echo "Lody CLI entry missing: $LODY_DEV_CLIENT_ENTRY (run pnpm --filter lody run dev:build)" >&2
  exit 1
fi

cd "$ROOT/apps/web-oss"
WEB_OSS_DIR="$ROOT/apps/web-oss" \
  LODY_DEV_PORT="$PORT" \
  LODY_DEV_STREAMS_PORT="${STREAMS_PORT:-}" \
  LODY_DEV_RUN_DIR="$RUN_DIR" \
  LODY_BOARD_PATH="$BOARD_PATH" \
  node "$RUN_DIR/start.mjs" &
NODE_PID=$!
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if kill -0 "$NODE_PID" 2>/dev/null; then
    kill -TERM "$NODE_PID" 2>/dev/null || true
    wait "$NODE_PID" 2>/dev/null || true
  fi
  rm -rf "$RUN_DIR"
  exit "$status"
}
trap cleanup EXIT INT TERM
wait "$NODE_PID"
