// The loop's connection to the turn service: one POST, one event stream.
import { decodeTurnEvents, type TurnError, type TurnEvent, type TurnRequest } from './turn-protocol.ts';

const unreachable = (message: string): TurnEvent => ({ event: 'error', data: { code: 'UPSTREAM_UNAVAILABLE', message, retryable: true } });
/** The service answered and the stream ended before its reply was whole. */
const dropped = (message: string): TurnEvent => ({ event: 'error', data: { code: 'STREAM_DROPPED', message, retryable: true } });

/** `turn` for `LoopDeps`, against a service at `base` (no trailing slash).
 *  `credentials` is for the hosted service, which knows the reader by a
 *  cookie on its own origin: `include` sends it. Left out, the browser's
 *  default holds, which sends no cookie to another origin. */
export function fetchTurn(base: string, fetcher: typeof fetch = fetch, credentials?: RequestCredentials): (request: TurnRequest, signal: AbortSignal) => AsyncIterable<TurnEvent> {
  return async function* turn(request, signal) {
    let response: Response;
    try {
      response = await fetcher(`${base}/v1/agent/turn`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal, ...(credentials ? { credentials } : {}) });
    } catch (error) {
      if (signal.aborted) return;
      yield unreachable('The agent service could not be reached.');
      return;
    }
    if (!response.ok || !response.body) {
      let error: TurnError | null = null;
      try { error = ((await response.json()) as { error?: TurnError }).error ?? null; } catch { /* not JSON */ }
      yield error && typeof error.code === 'string' ? { event: 'error', data: error } : unreachable(`The agent service answered ${response.status}.`);
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let rest = '';
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const out = decodeTurnEvents(rest + decoder.decode(value, { stream: true }));
        rest = out.rest;
        for (const event of out.events) { if (event.event !== 'text') finished = true; yield event; }
      }
    } catch (error) {
      if (signal.aborted) return;
      yield dropped('The connection to the agent service was lost.');
      return;
    }
    if (!finished && !signal.aborted) yield dropped('The agent service closed the stream without a reply.');
  };
}
