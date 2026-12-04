import { renderBootFailure } from '../../../packages/components/src/lib/boot-failure';

const TIMEOUT_MS = 20_000;

type Stage = 'session' | 'script' | 'start';
const waiting: Record<Stage, string> = {
  session: '会话检查没返回',
  script: '脚本还没下完',
  start: '应用还没启动',
};
const failed: Record<Stage, string> = {
  session: '连不上服务或会话检查失败',
  script: '脚本加载失败',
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
      const credentials = new TextEncoder().encode(`${data.get('username')}:${data.get('password')}`);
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
  let stage: Stage = 'session';
  let stopped = false;

  function failure(message: string, error?: unknown): void {
    stopped = true;
    abort.abort();
    renderBootFailure(root, error ?? message, {
      message: `${message}，已等 ${Math.floor((Date.now() - started) / 1000)} 秒`,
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

  const timer = window.setTimeout(() => failure(`加载超时：${waiting[stage]}`), TIMEOUT_MS);
  try {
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

    stage = 'script';
    const { mountApp } = await import('./main');
    if (stopped) return;
    stage = 'start';
    mountApp(root);
  } catch (error) {
    if (!stopped) failure(failed[stage], error);
  } finally {
    window.clearTimeout(timer);
  }
}

// Rollup also reuses this module's preload helper from application chunks.
if (import.meta.env.DEV || new URL(import.meta.url).pathname === location.pathname) {
  const root = document.getElementById('root');
  if (root) void boot(root);
}
