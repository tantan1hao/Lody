function deferred<T>(name: string, load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  let retry = 0;
  return () =>
    (pending ??= (async () => {
      try {
        return await load();
      } catch (error) {
        const template = globalThis.document?.querySelector<HTMLTemplateElement>('#boot-assets');
        const url = template?.content.querySelector<HTMLElement>(`[data-module="${name}"]`)?.dataset
          .src;
        if (!url) throw error;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            return await import(/* @vite-ignore */ url + '?lody-module-retry=' + ++retry);
          } catch (failure) {
            error = failure;
          }
        }
        throw error;
      }
    })().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
}

export const loadChatLanding = deferred(
  'chat-landing',
  () => import('@/components/chat/chat-landing')
);
export const loadMobileChatList = deferred(
  'mobile-chat-list-entry',
  () => import('@/components/mobile/mobile-chat-list-entry')
);
export const loadMachineRpc = deferred(
  'workspace-machine-rpc',
  () => import('../providers/workspace-machine-rpc')
);
export const loadDocumentMirrors = deferred(
  'workspace-document-mirrors',
  () => import('../providers/workspace-document-mirrors')
);
export const loadSessionDetail = deferred(
  'session-detail',
  () => import('@/components/sessions/session-detail')
);
export const loadTasksWorkspace = () => import('@/components/tasks/tasks-workspace');
