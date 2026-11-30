import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Layers, Loader2, PanelLeft, RotateCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';

export type SmywPreviewCandidate = {
  path: string;
  label: string;
  source: 'workspace' | 'wf' | 'example';
  mtimeMs: number;
};

type SmywLeftPreviewPanelProps = {
  sessionId: string;
  filePath: string;
  candidates: SmywPreviewCandidate[];
  onSelectPath: (filePath: string) => void;
  onClose: () => void;
  onFallbackToRight?: (filePath: string) => void;
  onSendFeedback: (markdown: string, approved: boolean) => void;
  macOSTitlebarInset?: boolean;
  isLeftSidebarCollapsed?: boolean;
  onExpandLeftSidebar?: () => void;
  disablePointerEvents?: boolean;
};

type ReadLocalPreviewHtmlResponse =
  | { ok: true; html: string; filePath: string; mtimeMs: number }
  | { ok: false; error: string };

export function SmywLeftPreviewPanel({
  sessionId,
  filePath,
  candidates,
  onSelectPath,
  onClose,
  onFallbackToRight,
  onSendFeedback,
  macOSTitlebarInset = false,
  isLeftSidebarCollapsed = false,
  onExpandLeftSidebar,
  disablePointerEvents = false,
}: SmywLeftPreviewPanelProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadHtml = useCallback(async () => {
    const ipc = typeof window !== 'undefined' ? window.ipc : undefined;
    if (!ipc?.invoke) {
      setError('当前不在 Lody 桌面端，无法读取本地原型文件');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = (await ipc.invoke('sessionControl.readLocalPreviewHtml', {
        filePath,
      })) as ReadLocalPreviewHtmlResponse | null | undefined;
      if (!res?.ok) {
        setHtml(null);
        setError(res?.error || '读取原型文件失败');
      } else {
        setHtml(res.html);
      }
    } catch (e) {
      setHtml(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [filePath]);

  useEffect(() => {
    void loadHtml();
  }, [loadHtml, reloadNonce, sessionId]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      const rec = data as {
        type?: unknown;
        action?: unknown;
        markdown?: unknown;
        approved?: unknown;
      };
      if (rec.type !== 'smyw:feedback') return;
      const markdown = typeof rec.markdown === 'string' ? rec.markdown.trim() : '';
      const approved = rec.approved === true;
      if (rec.action === 'copy') {
        if (!markdown) return;
        void navigator.clipboard
          ?.writeText(markdown)
          .then(() => {
            toast.success('已复制原型反馈，可直接粘贴到对话');
          })
          .catch(() => {
            toast.error('剪贴板写入失败，请尝试点「直接发回对话」');
          });
        return;
      }
      if (rec.action === 'send' || rec.action === 'approve') {
        const text =
          markdown ||
          (approved
            ? '✅ 用户已确认方案，可以开始实现'
            : '请看本次原型反馈（无新增批注内容）。');
        onSendFeedback(text, approved);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onSendFeedback]);

  const currentOptions = useMemo(() => {
    const hasSelected = candidates.some((c) => c.path === filePath);
    if (hasSelected || !filePath) return candidates;
    const base = filePath.split('/').slice(-2).join('/') || filePath;
    return [{ path: filePath, label: base, source: 'workspace' as const, mtimeMs: 0 }, ...candidates];
  }, [candidates, filePath]);

  const handleOpenExternal = useCallback(() => {
    const ipc = typeof window !== 'undefined' ? window.ipc : undefined;
    if (!ipc?.invoke || !filePath) return;
    void ipc
      .invoke('sessionControl.openLocalPreviewInBrowser', { filePath })
      .then((res) => {
        const r = res as { ok?: boolean; error?: string } | null | undefined;
        if (r && r.ok === false) {
          toast.error(`浏览器打开失败：${r.error ?? '未知错误'}`);
        }
      })
      .catch(() => {});
  }, [filePath]);

  const handleIframeLoad = useCallback(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'smyw:host-hello', host: 'lody' },
        '*'
      );
    } catch {
      // ignore cross-origin/detached errors
    }
  }, []);

  return (
    <div className="my-2 ml-2 mr-1 flex h-[calc(100%_-_1rem)] min-w-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-background shadow-[0_1px_3px_-1px_rgba(15,17,21,0.08),0_1px_2px_rgba(15,17,21,0.04)]">
      <div
        className={cn(
          'flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-background px-3',
          macOSTitlebarInset && isLeftSidebarCollapsed && 'pl-[4.5rem]'
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isLeftSidebarCollapsed && onExpandLeftSidebar ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onExpandLeftSidebar}
              aria-label="展开左侧会话栏"
              title="展开左侧会话栏"
              className="h-7 w-7 shrink-0 text-muted-foreground"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
          ) : null}
          <Layers className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="shrink-0 text-xs font-medium text-foreground">交互原型</span>
          {currentOptions.length > 0 ? (
            <select
              value={filePath}
              onChange={(e) => onSelectPath(e.target.value)}
              aria-label="选择原型文件"
              className="h-7 min-w-0 max-w-[260px] flex-1 truncate rounded-md border border-border/70 bg-muted/40 px-2 text-xs text-foreground outline-none focus:border-ring"
            >
              {currentOptions.map((item) => (
                <option key={item.path} value={item.path}>
                  {item.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="truncate text-xs text-muted-foreground">{filePath}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setReloadNonce((n) => n + 1)}
            aria-label="刷新原型"
            title="刷新（重读磁盘最新 preview.html）"
            className="h-7 w-7 text-muted-foreground"
          >
            <RotateCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={handleOpenExternal}
            aria-label="在浏览器中打开"
            title="在默认浏览器中打开原文件"
            className="h-7 w-7 text-muted-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="关闭左侧原型"
            title="关闭左侧原型"
            className="h-7 w-7 text-muted-foreground"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-white">
        {loading && html === null ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground bg-background">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在加载交互原型…</span>
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center bg-background">
            <div className="text-sm font-medium text-foreground">无法在左侧打开此原型</div>
            <div className="max-w-md break-all text-xs text-muted-foreground">
              {error}（{filePath}）
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
                重试
              </Button>
              {onFallbackToRight ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onClose();
                    onFallbackToRight(filePath);
                  }}
                >
                  改在右侧打开
                </Button>
              ) : null}
            </div>
          </div>
        ) : html !== null ? (
          <iframe
            ref={iframeRef}
            key={`${sessionId}:${filePath}:${reloadNonce}`}
            title="smyw 交互原型画布"
            srcDoc={html}
            onLoad={handleIframeLoad}
            sandbox="allow-scripts allow-forms allow-downloads allow-popups"
            className={cn(
              'h-full w-full border-0 bg-white',
              disablePointerEvents && 'pointer-events-none'
            )}
          />
        ) : null}
      </div>
    </div>
  );
}
