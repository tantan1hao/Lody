import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  getMachineRoomId,
  getSessionRoomId,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { machineMetaCacheAtom, sessionMetaCacheAtom } from '@/atoms/doc-meta';

export const LOCAL_FULL_BOARD_URL = '/.well-known/lody-board.json';
export const LOCAL_FULL_MACHINE_ID = 'local-full' as MachineId;
export const LOCAL_FULL_MAIN_BRAIN_ID = 'local-main-brain' as SessionId;
const LOCAL_FULL_USER_ID = 'local:owner';

type LocalBoardFile = {
  wfBoard?: {
    cards?: unknown;
    holds?: unknown;
  };
};

/**
 * Local phone acceptance serves the board next to the web app. A missing file
 * is the normal hosted case and leaves the caches alone.
 */
type LocalWfBoard = NonNullable<LocalBoardFile['wfBoard']>;

let loadedBoard: LocalWfBoard | null = null;

function machineHasBoard(machines: Record<string, MachineMeta>): boolean {
  const current = machines[getMachineRoomId(LOCAL_FULL_MACHINE_ID)] as
    | (MachineMeta & { wfBoard?: unknown })
    | undefined;
  return Boolean(current?.wfBoard);
}

function hasVisibleMainBrain(sessions: Record<string, SessionMeta>): boolean {
  return Object.values(sessions).some(
    (session) => !session.isArchived && !session.parentSessionId && session.title?.trim() === '主脑'
  );
}

function applyLocalFullBoard(
  wfBoard: LocalWfBoard,
  userId: string | null,
  setMachines: (update: (prev: Record<string, MachineMeta>) => Record<string, MachineMeta>) => void,
  setSessions: (update: (prev: Record<string, SessionMeta>) => Record<string, SessionMeta>) => void
): void {
  setMachines((prev) => {
    if (machineHasBoard(prev)) return prev;
    return {
      ...prev,
      [getMachineRoomId(LOCAL_FULL_MACHINE_ID)]: {
        id: LOCAL_FULL_MACHINE_ID,
        name: 'Local',
        cliVersion: '0.0.0',
        os: 'local',
        sessions: [],
        wfBoard,
      } as MachineMeta,
    };
  });
  setSessions((prev) => {
    if (hasVisibleMainBrain(prev)) return prev;
    return {
      ...prev,
      [getSessionRoomId(LOCAL_FULL_MAIN_BRAIN_ID)]: {
        id: LOCAL_FULL_MAIN_BRAIN_ID,
        title: '主脑',
        userId: userId ?? LOCAL_FULL_USER_ID,
        machineId: LOCAL_FULL_MACHINE_ID,
        cliType: 'builtin',
        agentType: 'claude',
        isArchived: false,
        createdAt: new Date().toISOString(),
        lastMessageAt: Date.now(),
      } as SessionMeta,
    };
  });
}

export function useLocalFullBoard(): void {
  const setMachines = useSetAtom(machineMetaCacheAtom);
  const setSessions = useSetAtom(sessionMetaCacheAtom);
  const machines = useAtomValue(machineMetaCacheAtom);
  const sessions = useAtomValue(sessionMetaCacheAtom);
  const userId = useAtomValue(userAtom)?.id ?? null;
  const boardReady = machineHasBoard(machines);
  const brainReady = hasVisibleMainBrain(sessions);

  useEffect(() => {
    let cancelled = false;
    void fetch(LOCAL_FULL_BOARD_URL, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return null;
        return (await response.json()) as LocalBoardFile;
      })
      .then((body) => {
        if (cancelled || !body?.wfBoard || typeof body.wfBoard !== 'object') return;
        loadedBoard = body.wfBoard;
        applyLocalFullBoard(body.wfBoard, userId, setMachines, setSessions);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [setMachines, setSessions, userId]);

  useEffect(() => {
    if ((boardReady && brainReady) || !loadedBoard) return;
    applyLocalFullBoard(loadedBoard, userId, setMachines, setSessions);
  }, [boardReady, brainReady, setMachines, setSessions, userId]);
}
