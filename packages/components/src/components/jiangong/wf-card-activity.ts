const SHELVED_AFTER_SECONDS = 36 * 3600;
const RUNNING_OUTPUT_WINDOW_SECONDS = 10 * 60;
const failureStatuses = new Set([
  'review_fail',
  'fail',
  'failed',
  'error',
  'timeout',
  'lost',
  'needs_input',
  'unverified',
]);

export function isShelvedFailure(
  card: { status?: string; unverified?: boolean },
  activitySec: number,
  nowSec: number
): boolean {
  return (
    activitySec > 0 &&
    nowSec - activitySec > SHELVED_AFTER_SECONDS &&
    (card.unverified === true || failureStatuses.has(card.status ?? ''))
  );
}

export function hasRecentWfOutput(lastOutputAt: number | undefined, nowSec: number): boolean {
  return Boolean(lastOutputAt && nowSec - lastOutputAt <= RUNNING_OUTPUT_WINDOW_SECONDS);
}
