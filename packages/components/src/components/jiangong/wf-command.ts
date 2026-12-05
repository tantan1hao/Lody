import { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { toast } from 'sonner';
import { getMachineRoomId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';

/**
 * 给 wf 下令：写到会话所在机器信息的 wfCmd:<编号>，macpro 上的同步程序每 20 秒用 wf 执行，结果写回 wfCmdDone:<编号>。
 * 监工看板和 wf 会话的聊天框都走这里。会话里直接聊天发 from: 'chat'：卡在跑插话给工人，卡已结束交给实施卡续跑
 * （规则见 sessions/wf-notice-text 的 wfChatRoute；不在 Lody 里另起一轮模型，免得和后台 wf 撞车、被同步冲掉）。
 */
/** steer：在跑的卡插话给工人（会话里直接聊天用，不先停）。 */
export type WfAction = 'stop' | 'resume' | 'redirect' | 'steer' | 'pm';

export type WfCommand = { action: WfAction; card?: string; text?: string; ownerBot?: string; from?: 'chat' | 'board' };

export function useSendCommand() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machines = useAtomValue(machineMetaCacheAtom);
  const [pending, setPending] = useState<Record<string, { label: string; toastId: string | number }>>({});
  useEffect(() => {
    if (Object.keys(pending).length === 0) return;
    const metas = Object.values(machines) as unknown as Array<Record<string, unknown>>;
    const done: string[] = [];
    for (const [id, p] of Object.entries(pending)) {
      const raw = metas.map((m) => m[`wfCmdDone:${id}`]).find((v) => typeof v === 'string') as string | undefined;
      if (!raw) continue;
      let res: { ok?: boolean; msg?: string } = {};
      try {
        res = JSON.parse(raw);
      } catch {
        res = { ok: false, msg: raw };
      }
      if (res.ok) toast.success(`${p.label}：${res.msg || '已执行'}`, { id: p.toastId, duration: 6000 });
      else toast.error(`${p.label}：${res.msg || '没成功'}`, { id: p.toastId, duration: 10000 });
      done.push(id);
    }
    if (done.length) {
      setPending((prev) => {
        const next = { ...prev };
        for (const id of done) delete next[id];
        return next;
      });
    }
  }, [machines, pending]);
  return useCallback(
    async (machineId: string | undefined, label: string, cmd: WfCommand): Promise<boolean> => {
      if (!runtime) {
        toast.error('Lody 还没连上');
        return false;
      }
      if (!machineId) {
        toast.error('不知道这件事在哪台机器上');
        return false;
      }
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      try {
        await runtime.writer.upsertDocMeta(getMachineRoomId(machineId as never), {
          [`wfCmd:${id}`]: JSON.stringify({ ...cmd, at: Date.now() }),
        } as never);
        const toastId = toast.loading(`${label}：已发出，macpro 半分钟内执行`);
        setPending((prev) => ({ ...prev, [id]: { label, toastId } }));
        return true;
      } catch (e) {
        toast.error(`${label}：没发出去（${e instanceof Error ? e.message : String(e)}）`);
        return false;
      }
    },
    [runtime]
  );
}
