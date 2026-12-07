import type { RouterHistory } from '@tanstack/react-router';

type BrainOwnerVisit = { taskId: string; fromIndex: number };

declare module '@tanstack/react-router' {
  interface HistoryState {
    brainOwnerVisit?: BrainOwnerVisit;
    brainTaskDetailFromSidebar?: string;
  }
}

export function brainOwnerState(history: RouterHistory, taskId: string) {
  return { brainOwnerVisit: { taskId, fromIndex: history.location.state.__TSR_index } };
}

export function returnFromBrainOwner(history: RouterHistory) {
  const visit = history.location.state.brainOwnerVisit;
  if (!visit) return false;
  const distance = history.location.state.__TSR_index - visit.fromIndex;
  if (distance < 1) return false;
  history.go(-distance);
  return true;
}
