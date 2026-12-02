const STATE_SCROLL_MAX_DURATION_MS = 2500;
const STATE_SCROLL_TIMEOUT_RESERVE_MS = 500;
const STATE_SCROLL_MIN_DURATION_MS = 100;

export function resolveStateScrollBudget(remainingMs) {
  let remaining = 0;
  try {
    const value = Number(remainingMs);
    if (Number.isFinite(value)) remaining = Math.max(0, Math.floor(value));
  } catch {}
  const maxDurationMs = Math.min(
    STATE_SCROLL_MAX_DURATION_MS,
    remaining - STATE_SCROLL_TIMEOUT_RESERVE_MS,
  );
  if (maxDurationMs < STATE_SCROLL_MIN_DURATION_MS) {
    return {
      skipped: true,
      remainingMs: remaining,
      maxDurationMs: 0,
      timeoutMs: 0,
    };
  }
  return {
    skipped: false,
    remainingMs: remaining,
    maxDurationMs,
    timeoutMs: Math.min(
      4500,
      remaining,
      maxDurationMs + STATE_SCROLL_TIMEOUT_RESERVE_MS,
    ),
  };
}
