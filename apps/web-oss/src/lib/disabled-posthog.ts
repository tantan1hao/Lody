const discard = () => undefined;

// Self-hosted Web has telemetry disabled. Shared callers can still issue events.
export default {
  __loaded: false,
  capture: discard,
  captureException: discard,
  group: discard,
  identify: discard,
  init: discard,
  register: discard,
  reset: discard,
};
