/**
 * Best-effort, per-instance throttle.
 *
 * This is NOT a security control: Vercel runs many instances, so an in-memory
 * counter cannot bound a determined caller. It exists to blunt an accidental
 * model loop. Authentication is what stops an attacker.
 */
const WINDOW_MS = 60_000;
const MAX_IN_WINDOW = 120;

let windowStart = Date.now();
let count = 0;

export function hitRateLimit(): { ok: true } | { ok: false; retryAfter: number } {
  const now = Date.now();
  if (now - windowStart > WINDOW_MS) {
    windowStart = now;
    count = 0;
  }
  count++;
  if (count > MAX_IN_WINDOW) {
    return { ok: false, retryAfter: Math.ceil((windowStart + WINDOW_MS - now) / 1000) };
  }
  return { ok: true };
}

export function __resetRateLimitForTests(): void {
  windowStart = Date.now();
  count = 0;
}
