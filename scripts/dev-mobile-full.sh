#!/usr/bin/env bash
# Start the real web-oss entry for phone acceptance (home, main brain, 监工).
# Port: WF_PORT_BASE when set, otherwise a free loopback port.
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

RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lody-dev-mobile-full.XXXXXX")"
cleanup() {
  local status=$?
  rm -rf "$RUN_DIR"
  exit "$status"
}
trap cleanup EXIT INT TERM

cat >"$RUN_DIR/start.mjs" <<'EOF'
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const webOss = process.env.WEB_OSS_DIR;
const port = Number(process.env.LODY_DEV_PORT);
const origin = `http://127.0.0.1:${port}`;
const boardPath = process.env.LODY_BOARD_PATH || '';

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

const plugin = {
  name: 'lody-dev-mobile-full',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url?.split('?')[0];
      if (url === '/.well-known/lody-oss.json') {
        sendJson(res, ossJson);
        return;
      }
      if (url === '/.well-known/lody-board.json') {
        sendJson(res, boardJson);
        return;
      }
      next();
    });
  },
};

const loaded = await vite.loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  path.join(webOss, 'vite.config.ts')
);
if (!loaded) throw new Error('Could not load the web-oss Vite config');
const config = loaded.config;
config.configFile = false;
config.server = {
  ...config.server,
  host: '127.0.0.1',
  port,
  strictPort: true,
};
config.plugins = [...(config.plugins ?? []), plugin];

const server = await vite.createServer(config);
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  server
    .close()
    .catch(() => {})
    .finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
await server.listen();
console.log(`mobile full entry: ${origin}`);
console.log(`board: ${boardPath || 'sample'}`);
EOF

cd "$ROOT/apps/web-oss"
set -m
WEB_OSS_DIR="$ROOT/apps/web-oss" \
  LODY_DEV_PORT="$PORT" \
  LODY_BOARD_PATH="$BOARD_PATH" \
  pnpm exec node "$RUN_DIR/start.mjs" &
NODE_PID=$!
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if kill -0 "$NODE_PID" 2>/dev/null; then
    kill -TERM -"$NODE_PID" 2>/dev/null || kill -TERM "$NODE_PID" 2>/dev/null || true
    wait "$NODE_PID" 2>/dev/null || true
  fi
  rm -rf "$RUN_DIR"
  exit "$status"
}
trap cleanup EXIT INT TERM
wait "$NODE_PID"
