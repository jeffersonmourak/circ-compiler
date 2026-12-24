// When the page asks the service again for what the account has used.
//
// The service counts a message as its first call starts and gives it back if
// that call ends without an answer, so the count can go up again after an
// error. The page therefore asks at the end of every message, however it
// ended. Where the service may learn of the end after the page does (the
// reader stopped, the stream dropped, the service was never reached: the
// error is then the page's own and carries no request id) it asks once more
// a little later.
import type { LoopEvent } from './loop.ts';

/** How long after such an end the page asks again, in milliseconds. */
export const USAGE_RECHECK_MS = 2000;

/** True when the service may not have settled the call by the time the page heard of its end. */
export function settlesLate(event: Extract<LoopEvent, { type: 'end' }>): boolean {
  if (event.error) return event.error.requestId === undefined;
  return event.reason === 'stopped';
}

/** Ask for the usage again as messages end. Returns how to stop watching. */
export function watchUsage(on: (listener: (event: LoopEvent) => void) => () => void, auth: { refresh(): Promise<void> }, later: (run: () => void, ms: number) => unknown = setTimeout): () => void {
  let live = true;
  const ask = () => { if (live) void auth.refresh().catch(() => { /* the next end asks again */ }); };
  const off = on((event) => {
    if (event.type !== 'end') return;
    ask();
    if (settlesLate(event)) later(ask, USAGE_RECHECK_MS);
  });
  return () => { live = false; off(); };
}
