import { useEffect } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import {
  getMachineRoomId,
  getSessionRoomId,
  projectWfBoardCards,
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
    ccRulings?: Record<string, string | null>;
    /** result.json objects. Projected into `cards` before the sidebar groups them. */
    runs?: unknown;
    seedSessions?: boolean;
  };
  /**
   * 主脑台账（机器信息 brainTasks 键的合成数据），本地手机验收用；和
   * wfBoard 一起从 /.well-known/lody-board.json 读进来，写到 local-full
   * 机器上。缺省时不写这个键，界面按旧逻辑走。
   */
  brainTasks?: unknown;
};

export const localFullCcRulingsAtom = atom<Readonly<Record<string, string | null>>>({});

/**
 * Local phone acceptance serves the board next to the web app. A missing file
 * is the normal hosted case and leaves the caches alone.
 */
type LocalWfBoard = NonNullable<LocalBoardFile['wfBoard']>;

declare global {
  var __lodyStartupBoard: Promise<unknown> | undefined;
}

let loadedBoard: LocalWfBoard | null = null;
let loadedBrainTasks: unknown;
let boardRequest: Promise<LocalBoardFile | null> | undefined;

function readLocalBoardFile(): Promise<LocalBoardFile | null> {
  if (boardRequest) return boardRequest;
  const startupBoard = globalThis.__lodyStartupBoard;
  globalThis.__lodyStartupBoard = undefined;
  boardRequest = (
    startupBoard ??
    fetch(LOCAL_FULL_BOARD_URL, { cache: 'no-store' }).then((response) =>
      response.ok ? response.json() : null
    )
  )
    .then((value: unknown) => {
      const file = value as LocalBoardFile | null;
      return file && typeof file === 'object' ? file : null;
    })
    .catch(() => null)
    .finally(() => {
      boardRequest = undefined;
    });
  return boardRequest;
}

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

function materializeBoard(board: LocalWfBoard): LocalWfBoard {
  const runs = Array.isArray(board.runs) ? board.runs : [];
  const rulings = board.ccRulings;
  const hasRuling = Boolean(rulings && Object.keys(rulings).length > 0);
  if (runs.length === 0 && !hasRuling) return board;
  return {
    ...board,
    cards: projectWfBoardCards({
      cards: Array.isArray(board.cards) ? board.cards : [],
      runs,
      ccRulings: rulings,
    }),
  };
}

function applyLocalFullBoard(
  wfBoard: LocalWfBoard,
  brainTasks: unknown,
  userId: string | null,
  setMachines: (update: (prev: Record<string, MachineMeta>) => Record<string, MachineMeta>) => void,
  setSessions: (update: (prev: Record<string, SessionMeta>) => Record<string, SessionMeta>) => void
): void {
  setMachines((prev) => {
    const roomId = getMachineRoomId(LOCAL_FULL_MACHINE_ID);
    if (machineHasBoard(prev)) {
      // 机器行已经在了（同一会话里早先发过）：合成 brainTasks 变了才单独补这个键。
      const current = prev[roomId] as (MachineMeta & { brainTasks?: unknown }) | undefined;
      if (brainTasks === undefined || current?.brainTasks === brainTasks) return prev;
      return { ...prev, [roomId]: { ...current, brainTasks } as MachineMeta };
    }
    return {
      ...prev,
      [roomId]: {
        id: LOCAL_FULL_MACHINE_ID,
        name: 'Local',
        cliVersion: '0.0.0',
        os: 'local',
        sessions: [],
        wfBoard,
        ...(brainTasks !== undefined ? { brainTasks } : {}),
      } as MachineMeta,
    };
  });
  setSessions((prev) => {
    const owner = userId ?? LOCAL_FULL_USER_ID;
    let next = prev;
    if (!hasVisibleMainBrain(prev)) {
      next = {
        ...prev,
        [getSessionRoomId(LOCAL_FULL_MAIN_BRAIN_ID)]: {
          id: LOCAL_FULL_MAIN_BRAIN_ID,
          title: '主脑',
          userId: owner,
          machineId: LOCAL_FULL_MACHINE_ID,
          cliType: 'builtin',
          agentType: 'claude',
          isArchived: false,
          createdAt: new Date().toISOString(),
          lastMessageAt: Date.now(),
        } as SessionMeta,
      };
    }
    if (!wfBoard.seedSessions || !Array.isArray(wfBoard.cards)) return next;
    for (const entry of wfBoard.cards) {
      if (!entry || typeof entry !== 'object') continue;
      const card = entry as { card?: unknown; title?: unknown };
      if (typeof card.card !== 'string' || !card.card) continue;
      const id = `local-card-${card.card}` as SessionId;
      const roomId = getSessionRoomId(id);
      if (next[roomId]) continue;
      if (next === prev) next = { ...prev };
      const updatedAt =
        typeof (entry as { updatedAt?: unknown }).updatedAt === 'number'
          ? (entry as { updatedAt: number }).updatedAt
          : Math.floor(Date.now() / 1000);
      next[roomId] = {
        id,
        title: typeof card.title === 'string' && card.title ? card.title : card.card,
        userId: owner,
        machineId: LOCAL_FULL_MACHINE_ID,
        cliType: 'builtin',
        agentType: 'claude',
        isArchived: false,
        createdAt: new Date(updatedAt * 1000).toISOString(),
        lastMessageAt: updatedAt * 1000,
        wf: entry,
      } as SessionMeta;
    }
    return next;
  });
}

export function useLocalFullBoard(): void {
  const setMachines = useSetAtom(machineMetaCacheAtom);
  const setSessions = useSetAtom(sessionMetaCacheAtom);
  const machines = useAtomValue(machineMetaCacheAtom);
  const sessions = useAtomValue(sessionMetaCacheAtom);
  const userId = useAtomValue(userAtom)?.id ?? null;
  const setRulings = useSetAtom(localFullCcRulingsAtom);
  const boardReady = machineHasBoard(machines);
  const brainReady = hasVisibleMainBrain(sessions);
  const seedsReady = boardSeedsReady(sessions, loadedBoard);

  const publish = (board: LocalWfBoard) => {
    const materialized = materializeBoard(board);
    const rulings = materialized.ccRulings;
    if (rulings && typeof rulings === 'object' && !Array.isArray(rulings)) setRulings(rulings);
    applyLocalFullBoard(materialized, loadedBrainTasks, userId, setMachines, setSessions);
  };

  useEffect(() => {
    let cancelled = false;
    void readLocalBoardFile()
      .then((file) => {
        if (cancelled || !file) return;
        loadedBoard = materializeBoard(file.wfBoard ?? {});
        loadedBrainTasks = file.brainTasks;
        publish(loadedBoard);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [setMachines, setRulings, setSessions, userId]);

  useEffect(() => {
    if ((boardReady && brainReady && seedsReady) || !loadedBoard) return;
    publish(loadedBoard);
  }, [boardReady, brainReady, seedsReady, setMachines, setRulings, setSessions, userId]);
}

function boardSeedsReady(
  sessions: Record<string, SessionMeta>,
  board: LocalWfBoard | null
): boolean {
  if (!board?.seedSessions || !Array.isArray(board.cards)) return true;
  return board.cards.every((entry) => {
    if (!entry || typeof entry !== 'object') return true;
    const card = (entry as { card?: unknown }).card;
    if (typeof card !== 'string' || !card) return true;
    return Boolean(sessions[getSessionRoomId(`local-card-${card}` as SessionId)]);
  });
}
