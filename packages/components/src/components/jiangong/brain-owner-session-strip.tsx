import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { getMachineRoomId, type MachineId } from '@lody/shared';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { useBrainTaskDetails, useBrainTaskStatus } from './brain-task-detail';
import { pickBrainTasks, type BrainTask } from './brain-tasks';

function TaskLabel({ task, round }: { task: BrainTask; round?: number }) {
  const { t } = useTranslation();
  const status = useBrainTaskStatus(task.status);
  return (
    <>
      <span className="shrink-0 font-medium">{t('jiangong.ownerDetail.brain')}</span>
      <span className="min-w-0 flex-1 truncate text-left">{task.title}</span>
      <span className="shrink-0 text-muted-foreground">
        {round === undefined
          ? t('jiangong.ownerDetail.unknownRound')
          : t('jiangong.ownerDetail.roundNumber', { round })}
        {' · '}
        {status}
      </span>
      <ChevronRight aria-hidden className="size-3 shrink-0" />
    </>
  );
}

export function BrainOwnerSessionStrip({
  taskId,
  sessionId,
  onBack,
}: {
  taskId: string;
  sessionId: string;
  onBack?: () => void;
}) {
  const { t } = useTranslation();
  const machines = useAtomValue(machineMetaCacheAtom);
  const board = useMemo(() => pickBrainTasks(Object.values(machines)), [machines]);
  const task = board?.tasks.find((item) => item.id === taskId && item.sessionId === sessionId);
  const machine = board?.machineId
    ? machines[getMachineRoomId(board.machineId as MachineId)]
    : undefined;
  const details = useBrainTaskDetails(board, machine, new Date());
  if (!task) return null;
  return (
    <div className="flex h-10 shrink-0 items-stretch border-b bg-background text-xs">
      {onBack ? (
        <button
          type="button"
          aria-label={t('jiangong.ownerDetail.back')}
          onClick={onBack}
          className="grid w-10 shrink-0 place-items-center hover:bg-hover"
        >
          <ArrowLeft aria-hidden className="size-4" />
        </button>
      ) : null}
      <button
        type="button"
        data-brain-owner-session-strip={task.id}
        aria-haspopup="dialog"
        onClick={() => details.open(task)}
        className="flex min-w-0 flex-1 items-center gap-2 px-3 hover:bg-hover"
      >
        <TaskLabel task={task} round={task.round ?? details.live.get(task.id)?.round} />
      </button>
      {details.dialog}
    </div>
  );
}
