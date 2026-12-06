import { renderBootFailure } from '../../../packages/components/src/lib/boot-failure';
import { MOBILE_LAYOUT_BREAKPOINT } from '../../../packages/shared/src/layout';
import { DOWNLOAD_RETRY_KEY } from './lib/boot-download-retry-key';

const TIMEOUT_MS = 20_000;
const DOWNLOAD_RETRY_DELAYS_MS = [350, 1000];

function reserveDownloadRetry(): number | undefined {
  try {
    const retries = Number(sessionStorage.getItem(DOWNLOAD_RETRY_KEY) ?? 0);
    const delay = DOWNLOAD_RETRY_DELAYS_MS[retries];
    if (delay === undefined) return;
    sessionStorage.setItem(DOWNLOAD_RETRY_KEY, String(retries + 1));
    return delay;
  } catch {
    // Do not reload when the retry count cannot survive navigation.
    return undefined;
  }
}

function clearDownloadRetries(): void {
  try {
    sessionStorage.removeItem(DOWNLOAD_RETRY_KEY);
  } catch {
    // Storage may be unavailable even though the app can start.
  }
}

declare global {
  var __lodyStartupWasm: Map<string, Promise<ArrayBuffer>> | undefined;
}

type Stage = 'session' | 'download' | 'start';
const waiting: Record<Stage, string> = {
  session: '会话检查没返回',
  download: '下载应用资源',
  start: '应用还没启动',
};
const failed: Record<Stage, string> = {
  session: '连不上服务或会话检查失败',
  download: '应用资源下载失败',
  start: '应用启动失败',
};

function showLogin(root: HTMLElement): void {
  const template = document.querySelector<HTMLTemplateElement>('#login-template')!;
  root.replaceChildren(template.content.cloneNode(true));
  const form = root.querySelector('form')!;
  const message = form.querySelector('[role="alert"]')!;
  const button = form.querySelector('button')!;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.textContent = '';
    button.disabled = true;
    const data = new FormData(form);
    try {
      const credentials = new TextEncoder().encode(
        `${data.get('username')}:${data.get('password')}`
      );
      const response = await fetch('/session', {
        credentials: 'include',
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: 'Basic ' + btoa(String.fromCharCode(...credentials)) },
      });
      if (!response.ok) {
        message.textContent = response.status === 401 ? '用户名或密码不对' : '登录服务暂时不可用';
        return;
      }
      const token = response.headers.get('X-Lody-Session');
      if (!token) {
        message.textContent = '登录成功但没有会话，请重试';
        return;
      }
      // Safari may ignore Set-Cookie on a fetch response.
      document.cookie = `lody_oss_session=${encodeURIComponent(token)}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`;
      location.replace('/');
    } catch {
      message.textContent = '连不上服务器，请重试';
    } finally {
      button.disabled = false;
    }
  });
}

async function boot(root: HTMLElement): Promise<void> {
  const started = Date.now();
  const abort = new AbortController();
  const startup: { stage: Stage } = { stage: 'session' };
  let stopped = false;
  let downloaded = 0;
  let timer: number | undefined;
  let interrupted: unknown;
  const status = root.querySelector('#boot-status');

  function armWatchdog(): void {
    window.clearTimeout(timer);
    timer = window.setTimeout(
      () => failure(`加载超时：${waiting[startup.stage]}`, interrupted),
      TIMEOUT_MS
    );
  }

  function progress(bytes = 0): void {
    if (stopped) return;
    downloaded += bytes;
    armWatchdog();
    if (status) status.textContent = `正在加载 Lody OSS… ${downloaded} 字节`;
  }

  async function downloadWasm(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url, { mode: 'cors', signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}: ${url}`);
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.byteLength > 0) progress(chunk.byteLength);
          controller.enqueue(chunk);
        },
      })
    );
    return new Response(body).arrayBuffer();
  }

  function failure(message: string, error?: unknown): void {
    stopped = true;
    window.clearTimeout(timer);
    abort.abort();
    clearDownloadRetries();
    renderBootFailure(root, error ?? message, {
      message: `${message}，已下载 ${downloaded} 字节，已等 ${Math.floor((Date.now() - started) / 1000)} 秒`,
      labels: {
        kicker: '启动失败',
        title: 'Lody OSS 无法启动',
        copy: '复制错误',
        reload: '重试',
        diagnostics: '诊断信息',
        copied: '已复制错误信息。',
        copyFailed: '复制失败，请打开诊断信息手动复制。',
        reloading: '正在重新加载…',
      },
    });
  }

  function reloadWhenOnline(): void {
    if (stopped) return;
    if (!navigator.onLine) {
      if (status) status.textContent = '应用资源下载中断，正在等待网络恢复…';
      window.addEventListener('online', reloadWhenOnline, { once: true, signal: abort.signal });
      return;
    }
    stopped = true;
    window.clearTimeout(timer);
    abort.abort();
    // Reload the module graph. The inline bootstrap gives the entry a fresh URL.
    location.reload();
  }

  async function start(): Promise<void> {
    const response = await fetch('/session/status', {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      signal: abort.signal,
    });
    if (stopped) return;
    if (response.status === 401 || response.status === 403) {
      showLogin(root);
      return;
    }
    if (!response.ok || !/^text\/plain(?:;|$)/i.test(response.headers.get('Content-Type') ?? '')) {
      throw new Error(`Invalid session status response (${response.status})`);
    }
    if (location.pathname === '/login') {
      location.replace('/');
      return;
    }

    startup.stage = 'download';
    progress();
    const home = location.pathname === '/' || location.pathname.endsWith('/chat');
    if (home) {
      globalThis.__lodyStartupBoard = fetch('/.well-known/lody-board.json', {
        cache: 'no-store',
        signal: abort.signal,
      })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null);
    }
    const assets = document.querySelector<HTMLTemplateElement>('#boot-assets');
    const wasm = new Map<string, Promise<ArrayBuffer>>();
    if (assets) {
      const links = assets.content.querySelectorAll<HTMLLinkElement>('link[data-lody-boot-wasm]');
      for (const link of links) {
        const url = new URL(link.getAttribute('href')!, document.baseURI).href;
        wasm.set(url, downloadWasm(url));
      }
    }
    // The WASM loaders consume these exact bytes. JS and CSS use the native
    // module loader directly, so no resource relies on HTTP cache for reuse.
    globalThis.__lodyStartupWasm = wasm;
    const app = import('./main');
    // Keep the optional hints off the cache-busting retry's module graph.
    let retrying = false;
    try {
      retrying = Boolean(sessionStorage.getItem(DOWNLOAD_RETRY_KEY));
    } catch {
      // A browser that blocks storage can still use its native module loader.
    }
    if (home && !retrying && window.innerWidth < MOBILE_LAYOUT_BREAKPOINT && assets) {
      for (const link of assets.content.querySelectorAll('link[data-lody-home]')) {
        document.head.append(link.cloneNode());
      }
    }
    const [{ mountApp }] = await Promise.all([app, Promise.all(wasm.values())]);
    if (stopped) return;
    delete globalThis.__lodyStartupWasm;
    startup.stage = 'start';
    progress();
    mountApp(root);
  }

  progress();
  try {
    await start();
    window.clearTimeout(timer);
    if (!stopped) clearDownloadRetries();
  } catch (error) {
    if (stopped) return;
    if (startup.stage === 'download') {
      const delay = reserveDownloadRetry();
      if (delay !== undefined) {
        interrupted = error;
        armWatchdog();
        window.setTimeout(reloadWhenOnline, delay);
        return;
      }
    }
    if (startup.stage === 'session' && !navigator.onLine) {
      interrupted = error;
      return;
    }
    failure(failed[startup.stage], error);
  }
}

// Start from the inline document or the dev entry in index.html. Rollup also
// imports a copy of this module for its preload helper, even in non-production builds.
const bootPath = new URL(import.meta.url).pathname;
if (bootPath === location.pathname || bootPath === '/src/boot.ts') {
  const root = document.getElementById('root');
  if (root) void boot(root);
}
