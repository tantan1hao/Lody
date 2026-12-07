declare global {
  var __lodyDeferredLoadFailed: ((error: unknown) => void) | undefined;
  var __lodyDeferredAssetSuffix: string | undefined;
  var __lodyDeferredBeforeReload: (() => void) | undefined;
}

function deferred<T>(load: () => Promise<T>, retryEntry?: (url: string) => Promise<T>) {
  let pending: Promise<T> | undefined;
  let retry = 0;
  return (options?: { prefetch: true }): Promise<T> => {
    pending ??= load()
      .catch(async (error: unknown) => {
        // The small RPC entry can recover without discarding the operation in progress.
        // The document recovery still owns failures in its dependency graph.
        const url = retryEntry
          ? globalThis.document
              ?.querySelector<HTMLTemplateElement>('#boot-assets')
              ?.content.querySelector<HTMLElement>('[data-module="workspace-machine-rpc"]')?.dataset
              .src
          : undefined;
        if (!url || !retryEntry || globalThis.__lodyDeferredAssetSuffix) throw error;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            return await retryEntry(url + '?lody-module-retry=' + ++retry);
          } catch (failure) {
            error = failure;
          }
        }
        throw error;
      })
      .catch((error: unknown) => {
        if (!globalThis.__lodyDeferredLoadFailed) pending = undefined;
        throw error;
      });
    if (options?.prefetch) return pending;
    return pending.catch((error: unknown) => {
      globalThis.__lodyDeferredLoadFailed?.(error);
      throw error;
    });
  };
}

export const loadChatLanding = deferred(() => import('@/components/chat/chat-landing'));
export const loadMobileChatList = deferred(
  () => import('@/components/mobile/mobile-chat-list-entry')
);
export const loadMachineRpc = deferred<typeof import('../providers/workspace-machine-rpc')>(
  () => import('../providers/workspace-machine-rpc'),
  (url) => import(/* @vite-ignore */ url)
);
export const loadDocumentMirrors = deferred(
  () => import('../providers/workspace-document-mirrors')
);
export const loadSessionDetail = deferred(() => import('@/components/sessions/session-detail'));
export const loadTasksWorkspace = () => import('@/components/tasks/tasks-workspace');
