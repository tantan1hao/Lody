# Web OSS contributor guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` also applies.

iOS Home Screen uses `apple-touch-icon` 180×180 (`<head>` link plus `/apple-touch-icon.png`), not the 192/512 PWA icons.

iOS Safari zooms the page when a focused input/textarea/select is under 16px.
Keep phone fields at `text-base` (16px). Do not “fix” that zoom with
`maximum-scale=1` / `user-scalable=no`. The coarse-pointer floor lives in
`packages/components/src/tailwind/index.css`.

Hashed `/assets/` and `/emojibase/` must send `Access-Control-Allow-Origin`
because Vite module tags use `crossorigin`. Without it, iOS Safari reports
`Importing a module script failed`.

iOS Safari often drops `Set-Cookie` from `fetch('/session')`. The login page
must also persist `X-Lody-Session` via `document.cookie` before navigating.

The Web build writes gzip and Brotli sidecars beside the same originals.
Deploy the sidecars with the originals. Serve them via Accept-Encoding
negotiation at the original URLs, keeping `gzip_static on` for fallback.
Avoid on-the-fly gzip for wasm and keep sidecars out of resource manifests.
The tiny boot module is inlined with its CSP hash so it can report failures
before any application module downloads. Feed both `/` and `/login` the built
HTML and expose `/session/status` through the same session gate as the Streams API.
Only the HTML's boot entry starts the watchdog. The emitted copy that Rollup
uses as a preload helper must stay inert under every `NODE_ENV`.

Startup asset failures get at most two automatic document reloads per boot,
tracked in session storage. A same-document import can reuse Safari's failed
module entry, and a reload can reuse the failed URL. The final retry uses a
fresh entry URL for preload, dynamic import, and imports from lazy chunks.
The idle watchdog still reports stalled downloads, and the boot
failure screen resets the retry budget for the user's next attempt.
Start the entry module and both WASM downloads after session validation. The
WASM loaders consume the bytes already read by boot. JS and CSS use native
loading. Startup must stay within budget with HTTP cache reuse disabled.
On the authenticated mobile home route, start loading the board after session
validation alongside the entry and WASM. On narrow home routes the same gate
activates native preloads for home modules, styles, and the bundled workspace
icon. Keep these hints inert on entry recovery so the retry's module graph owns
its URLs. The Web build checks the callable exports of the deferred workspace
entries. Requests use Vite's normal module and stylesheet loader. On an
on-demand download failure, the Retry button opens the same route in a fresh
document. The retry import map and stylesheet URLs use the same recovery suffix
so shared dependencies reload together. The map is fetched only on recovery
and its build-time CSP hash authorizes its contents. Ship the map as a
hashed `.txt` asset. The release smoke matches `.js` path prefixes in the
HTML, so a `.json` path would be checked as a nonexistent script.
The Web build
drops Flock's debug name section before hashing the WASM asset.
The self-hosted platform provider
owns the workspace configuration fetch. The cold hosted browser check opens
the workspace on an HTTPS origin with empty site storage, then opens a session.
The slow-network fixture budgets HTTP requests and encoded response bytes up to
the home task overview and rejects chunks for unopened features. Start
the chat, RPC and document-mirror prefetch after the initial metadata sync and
the painted home or an explicitly opened More view. Session Detail loads when
selected. The comparison records an immediate tap into the main conversation
on both revisions, a separate tap into the warmed chat list, prefetch transfers,
and recovery from interrupted JS entries, shared dependencies and stylesheets.
