// When the page asks the service again for the account's usage: at the end
// of every message, and once more where the service may settle late.
import { describe, expect, test } from 'bun:test';
import type { LoopEvent } from '../src/scripts/agent/loop.ts';
import { USAGE_RECHECK_MS, settlesLate, watchUsage } from '../src/scripts/agent/usage-watch.ts';

function setup() {
  const listeners = new Set<(event: LoopEvent) => void>();
  const later: { run: () => void; ms: number }[] = [];
  let asked = 0;
  const stop = watchUsage((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, { refresh: async () => { asked += 1; } }, (run, ms) => { later.push({ run, ms }); });
  const emit = (event: LoopEvent) => { for (const listener of Array.from(listeners)) listener(event); };
  return { emit, later, stop, asked: () => asked, listening: () => listeners.size };
}
const fromService = { code: 'UPSTREAM_UNAVAILABLE', message: 'The model could not be reached. Try again.', retryable: true, requestId: '3f9a1c2e' } as const;
const fromPage = { code: 'STREAM_DROPPED', message: 'The connection dropped.', retryable: true } as const;

describe('asking for the usage again', () => {
  test('a message that ends with an error asks at once: the count can have gone back up', () => {
    const w = setup();
    w.emit({ type: 'end', reason: 'error', error: fromService });
    expect(w.asked()).toBe(1);
    // The service settled before it sent the error: once is enough.
    expect(w.later).toEqual([]);
  });

  test('every code asks, the blocked ones included', () => {
    const w = setup();
    for (const code of ['INVALID_REQUEST', 'REFUSED', 'DAILY_LIMIT', 'RATE_LIMITED', 'INTERNAL_ERROR', 'UNAUTHENTICATED'] as const) w.emit({ type: 'end', reason: 'error', error: { code, message: 'x', retryable: false, requestId: 'aa00bb11' } });
    expect(w.asked()).toBe(6);
  });

  test('an error the page made itself asks at once and once more a little later: the service may not know yet that the call ended', () => {
    const w = setup();
    w.emit({ type: 'end', reason: 'error', error: fromPage });
    expect(w.asked()).toBe(1);
    expect(w.later.map((one) => one.ms)).toEqual([USAGE_RECHECK_MS]);
    w.later[0]!.run();
    expect(w.asked()).toBe(2);
  });

  test('a stop asks twice too, and an answer asks once', () => {
    const w = setup();
    w.emit({ type: 'end', reason: 'stopped' });
    expect([w.asked(), w.later.length]).toEqual([1, 1]);
    w.emit({ type: 'end', reason: 'done' });
    expect([w.asked(), w.later.length]).toEqual([2, 1]);
  });

  test('nothing but the end of a message asks', () => {
    const w = setup();
    w.emit({ type: 'text', text: 'Reading' } as LoopEvent);
    expect(w.asked()).toBe(0);
  });

  test('a refresh that fails breaks nothing, and the next end asks again', async () => {
    const listeners = new Set<(event: LoopEvent) => void>();
    let asked = 0;
    watchUsage((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, { refresh: async () => { asked += 1; throw new Error('offline'); } }, () => {});
    for (const listener of listeners) listener({ type: 'end', reason: 'error', error: fromService });
    await Promise.resolve();
    for (const listener of listeners) listener({ type: 'end', reason: 'done' });
    expect(asked).toBe(2);
  });

  test('once stopped, it listens no more and a late ask is dropped', () => {
    const w = setup();
    w.emit({ type: 'end', reason: 'error', error: fromPage });
    w.stop();
    w.later[0]!.run();
    w.emit({ type: 'end', reason: 'done' });
    expect([w.asked(), w.listening()]).toEqual([1, 0]);
  });

  test('which ends settle late', () => {
    expect(settlesLate({ type: 'end', reason: 'error', error: fromService })).toBe(false);
    expect(settlesLate({ type: 'end', reason: 'error', error: fromPage })).toBe(true);
    expect(settlesLate({ type: 'end', reason: 'stopped' })).toBe(true);
    expect(settlesLate({ type: 'end', reason: 'done' })).toBe(false);
  });
});
