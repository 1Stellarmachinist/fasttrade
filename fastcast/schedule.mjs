// 15-minute rebalance clock. The first call (no previous mark) is due.
// A non-finite timestamp is not due: a broken clock must not trade.
// Stops do not use this. A hard stop that waits for the next quarter-hour
// is not a stop.

export function isDue(lastMs, now, intervalMs) {
  if (!Number.isFinite(now) || !(intervalMs > 0)) return false;
  if (lastMs == null) return true;
  if (!Number.isFinite(lastMs)) return false;
  return now - lastMs >= intervalMs;
}
