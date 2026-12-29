// The words of each blocked, connection and stop state, and the two things
// under them: taking an unsent message back, and telling a dropped stream
// from a service that cannot be reached.
import { describe, expect, test } from 'bun:test';
import { toolDescriptors } from '../src/scripts/agent-tools/catalogue.ts';
import { CheckpointLog } from '../src/scripts/agent/checkpoint.ts';
import { AgentChat } from '../src/scripts/agent/loop.ts';
import { pinnedDescriptors } from '../src/scripts/agent/model-tools.ts';
import { COLD_START, describeDay, describeError, describeRoundCap, describeStopped, describeWait, isBlock, reportUrl, requestIdOf, retryWait, sendAgainIn, type Standing } from '../src/scripts/agent/states.ts';
import { fetchTurn } from '../src/scripts/agent/transport.ts';
import type { TurnError, TurnErrorCode, TurnEvent, TurnRequest } from '../src/scripts/agent/turn-protocol.ts';

const NOW = Date.parse('2026-12-23T18:48:00Z');
const clean: Standing = { changed: false, check: null, unchecked: 0 };
const failing: Standing = { changed: true, check: { built: false, errors: 1 }, unchecked: 0 };
const err = (code: TurnErrorCode, more: Partial<TurnError> = {}): TurnError => ({ code, message: 'from the service', retryable: false, ...more });
const kept = { kept: true, standing: clean, now: NOW };

describe('a blocked message, in the words of the boards', () => {
  test('daily limit', () => {
    expect(describeError(err('DAILY_LIMIT', { resetsAt: '2026-12-24T00:00:00Z' }), kept)).toEqual({ key: 'DAILY_LIMIT', title: 'Daily limit reached.', lines: ['Your message was not sent. It is kept below.', 'Resets in 5 h 12 min. Everything else in the playground still works.'] });
  });

  test('monthly ceiling', () => {
    expect(describeError(err('MONTHLY_CEILING', { resetsAt: '2027-01-01T00:00:00Z' }), kept)).toEqual({ key: 'MONTHLY_CEILING', title: 'Monthly allowance used up.', lines: ['Your message was not sent. It is kept below.', 'The free plan has a monthly ceiling as well as the daily count. It resets on Jan 1.'] });
  });

  test('free tier used up', () => {
    expect(describeError(err('FREE_TIER_EXHAUSTED', { resetsAt: '2027-01-01T00:00:00Z' }), kept)).toEqual({ key: 'FREE_TIER_EXHAUSTED', title: 'The free agent is used up for this month.', lines: ['This is the shared budget, not your account. It returns on Jan 1.', 'Your message is kept below. Everything else in the playground still works.'] });
  });

  test('rate limit', () => {
    expect(describeError(err('RATE_LIMITED', { retryable: true, retryAfterSeconds: 18 }), kept)).toEqual({ key: 'RATE_LIMITED', title: 'Slow down a little.', lines: ['Too many requests in a short time. Your message is kept below.'] });
    expect(sendAgainIn(18)).toBe('Send again in 18 s');
    expect(sendAgainIn(0)).toBe('Send again');
  });

  test('session expired', () => {
    expect(describeError(err('UNAUTHENTICATED'), kept)).toEqual({ key: 'UNAUTHENTICATED', title: 'Sign in again to continue', lines: ['Your session ended. This chat and your message are kept in this tab.'] });
  });

  test('a time the service did not give is not invented', () => {
    expect(describeError(err('DAILY_LIMIT'), kept).lines[1]).toBe('Everything else in the playground still works.');
    expect(describeError(err('DAILY_LIMIT', { resetsAt: 'soon' }), kept).lines[1]).toBe('Everything else in the playground still works.');
    expect(describeError(err('MONTHLY_CEILING'), kept).lines[1]).toBe('The free plan has a monthly ceiling as well as the daily count.');
    expect(describeError(err('FREE_TIER_EXHAUSTED'), kept).lines[0]).toBe('This is the shared budget, not your account.');
  });

  test('a block that falls in the middle of a reply does not say the message was not sent', () => {
    const state = describeError(err('DAILY_LIMIT'), { kept: false, standing: failing, now: NOW });
    expect(state.lines[0]).toBe('The reply stopped part-way. The change so far is applied and still has 1 error.');
    expect(JSON.stringify(state)).not.toContain('not sent');
    // A rate limit in the middle of a reply can be tried again where it stopped.
    expect(describeError(err('RATE_LIMITED', { retryable: true }), { kept: false, standing: clean, now: NOW }).action).toBe('retry');
  });

  test('the codes that hold a message back are the five the boards name and the off switch', () => {
    const all: TurnErrorCode[] = ['INVALID_REQUEST', 'VERSION_MISMATCH', 'CONVERSATION_TOO_LONG', 'TOOL_ROUND_CAP', 'UNAUTHENTICATED', 'DAILY_LIMIT', 'MONTHLY_CEILING', 'FREE_TIER_EXHAUSTED', 'RATE_LIMITED', 'REFUSED', 'UPSTREAM_UNAVAILABLE', 'STREAM_DROPPED', 'INTERNAL_ERROR', 'AGENT_OFF', 'CONSENT_REQUIRED', 'ACCOUNT_SUSPENDED'];
    expect(all.filter(isBlock)).toEqual(['UNAUTHENTICATED', 'DAILY_LIMIT', 'MONTHLY_CEILING', 'FREE_TIER_EXHAUSTED', 'RATE_LIMITED', 'AGENT_OFF', 'CONSENT_REQUIRED', 'ACCOUNT_SUSPENDED']);
  });

  test('an account on an earlier policy is told the policy changed, and its message is kept', () => {
    expect(describeError(err('CONSENT_REQUIRED'), { kept: true, standing: clean, now: NOW })).toEqual({ key: 'CONSENT_REQUIRED', title: 'The privacy policy changed.', lines: ['Agree to the new one to go on.', 'Your message is kept below.'] });
    expect(isBlock('CONSENT_REQUIRED')).toBe(true);
    // A suspended account: what it is, what still works, and where to write. The message is kept, as for any block.
    expect(describeError(err('ACCOUNT_SUSPENDED'), { kept: true, standing: clean, now: NOW })).toEqual({ key: 'ACCOUNT_SUSPENDED', title: 'This account is suspended.', lines: ['The agent takes no messages from it. The Terms say what leads to this.', 'You can still export your data or delete the account, under Account. Everything else in the playground still works.', 'Your message is kept below. If you think this is a mistake, write to the address in the Privacy policy.'] });
    expect(describeError(err('ACCOUNT_SUSPENDED'), { kept: true, standing: clean, now: NOW })).not.toHaveProperty('action');
  });

  test('a service that is switched off says so, and that it is not about this reader', () => {
    expect(describeError(err('AGENT_OFF'), { kept: true, standing: clean, now: NOW })).toEqual({ key: 'AGENT_OFF', title: 'The agent is switched off for now.', lines: ['It is off for everyone, not only for you.', 'Your message is kept below. Everything else in the playground still works.'] });
  });
});

describe('a connection state and a stop', () => {
  test('a dropped stream says what is applied and offers Retry', () => {
    const dropped = err('STREAM_DROPPED', { retryable: true });
    expect(describeError(dropped, { kept: false, standing: { changed: true, check: null, unchecked: 1 }, now: NOW })).toEqual({ key: 'STREAM_DROPPED', title: 'The connection dropped.', lines: ['The reply stopped part-way. The change made so far is applied.', 'Retry carries on with the same message.'], action: 'retry' });
    expect(describeError(dropped, { kept: false, standing: clean, now: NOW }).lines[0]).toBe('The reply stopped part-way.');
    // The first call of a message: the service counts it once, however often it is sent again.
    expect(describeError(dropped, { kept: false, standing: clean, now: NOW, first: true }).lines[1]).toBe('Sending again will not count twice.');
  });

  test('an agent that cannot be reached says the message was not counted only when no call of it was ever answered', () => {
    const unreachable = err('UPSTREAM_UNAVAILABLE', { retryable: true, message: 'The agent service could not be reached.' });
    expect(describeError(unreachable, { kept: false, standing: clean, now: NOW, first: true })).toEqual({ key: 'UPSTREAM_UNAVAILABLE', title: 'The agent could not be reached.', lines: ['This message was not counted.'], action: 'retry' });
    // A later call, or a retry of a message that was answered once: nothing is said about the count.
    expect(describeError(unreachable, { kept: false, standing: clean, now: NOW, first: false })).toEqual({ key: 'UPSTREAM_UNAVAILABLE', title: 'The agent could not be reached.', lines: ['The reply stopped part-way.', 'Retry carries on with the same message.'], action: 'retry' });
    expect(describeError(unreachable, { kept: false, standing: clean, now: NOW }).lines.join(' ')).not.toContain('counted');
  });

  test('a page older than the service is told to reload', () => {
    expect(describeError(err('VERSION_MISMATCH'), { kept: false, standing: clean, now: NOW })).toEqual({ key: 'VERSION_MISMATCH', title: 'The playground was updated.', lines: ['This tab runs an older version, so the agent cannot take the message.', 'Reload to get the new version. Your projects stay in this browser.'], action: 'reload' });
  });

  test('a refusal is not counted before any output, and says what is applied after', () => {
    expect(describeError(err('REFUSED'), { kept: false, standing: clean, now: NOW, first: true })).toEqual({ key: 'REFUSED', title: 'The model declined this request.', lines: ['It was not counted.', 'Rephrase it, or ask for something else.'] });
    // Part of a reply had arrived, or it was a later call.
    expect(describeError(err('REFUSED'), { kept: false, standing: clean, now: NOW, first: true, output: true })).toEqual({ key: 'REFUSED', title: 'The model declined to go on.', lines: ['Rephrase the request, or ask for something else.'] });
    expect(describeError(err('REFUSED'), { kept: false, standing: { changed: true, check: null, unchecked: 1 }, now: NOW })).toEqual({ key: 'REFUSED', title: 'The model declined to go on.', lines: ['The change made so far is applied. Keep it or revert it below.', 'Rephrase the request, or ask for something else.'] });
  });

  test('a request the service could not read is the page’s fault, and can be reported', () => {
    expect(describeError(err('INVALID_REQUEST'), { kept: false, standing: clean, now: NOW })).toEqual({ key: 'INVALID_REQUEST', title: 'The agent could not read this message.', lines: ['The request was not accepted. This is a fault in the playground, not in what you wrote.', 'Reload and try again.'], action: 'reload', report: true });
  });

  test('a daily limit reached part-way through a message says so without a count', () => {
    const state = describeError(err('DAILY_LIMIT'), { kept: false, standing: clean, now: NOW });
    expect(state.title).toBe('Daily limit reached.');
    expect(state.lines.join(' ')).not.toMatch(/\d+ left|no messages/);
  });

  test('a request id is read only when the service gave one, and only a short plain one', () => {
    expect(requestIdOf(err('REFUSED'))).toBeNull();
    expect(requestIdOf(err('REFUSED', { requestId: 'req_7f3a9c' }))).toBe('req_7f3a9c');
    expect(requestIdOf(err('REFUSED', { requestId: '<b>x</b>' }))).toBeNull();
    expect(requestIdOf({ ...err('REFUSED'), requestId: 7 } as never)).toBeNull();
  });

  test('a report carries the error code and the request id, and nothing else', () => {
    expect(reportUrl('INVALID_REQUEST', 'req_7f3a9c')).toBe('https://github.com/jeffersonmourak/circ-compiler/issues/new?template=agent-problem.yml&error-code=INVALID_REQUEST&request-id=req_7f3a9c');
    expect(reportUrl('INVALID_REQUEST', null)).toBe('https://github.com/jeffersonmourak/circ-compiler/issues/new?template=agent-problem.yml&error-code=INVALID_REQUEST');
  });

  test('the round cap says where the change stands and offers Continue', () => {
    expect(describeRoundCap(failing)).toEqual({ key: 'round_cap', title: 'Stopped at 12 tool rounds.', lines: ['The change so far is applied and still has 1 error.'], action: 'continue' });
    expect(describeRoundCap({ changed: true, check: { built: true, errors: 0 }, unchecked: 0 }).lines).toEqual(['The change so far is applied and builds.']);
    expect(describeRoundCap(clean).lines).toEqual([]);
  });

  test('a stop says what was applied before it', () => {
    expect(describeStopped(clean)).toEqual({ key: 'stopped', title: 'Stopped.', lines: [] });
    expect(describeStopped({ changed: true, check: null, unchecked: 1 }).lines).toEqual(['One change was applied before the stop and has not been compiled.']);
    expect(describeStopped({ changed: true, check: null, unchecked: 2 }).lines).toEqual(['2 changes were applied before the stop and have not been compiled.']);
    expect(describeStopped({ changed: true, check: { built: true, errors: 0 }, unchecked: 0 }).lines).toEqual(['The change made before the stop is applied.']);
  });

  test('the cold start', () => {
    expect(COLD_START).toEqual({ title: 'Waking the agent…', line: 'a few seconds', afterMs: 2000 });
  });

  test('waits and days', () => {
    expect(describeWait(30_000)).toBe('less than a minute');
    expect(describeWait(12 * 60_000)).toBe('12 min');
    expect(describeWait(72 * 3_600_000)).toBe('3 days');
    expect(describeDay(Date.parse('2027-01-01T00:00:00Z'))).toBe('Jan 1');
    expect(retryWait(err('RATE_LIMITED', { retryAfterSeconds: 17.2 }))).toBe(18);
    expect(retryWait(err('RATE_LIMITED', { retryAfterSeconds: 999_999 }))).toBe(3600);
    expect(retryWait(err('RATE_LIMITED', { retryAfterSeconds: -1 }))).toBeNull();
    expect(retryWait({ ...err('RATE_LIMITED'), retryAfterSeconds: '18' as unknown as number })).toBeNull();
  });
});

describe('the transport tells a dropped stream from a service that cannot be reached', () => {
  const request = { apiVersion: 1, messages: [] } as unknown as TurnRequest;
  test('the session cookie goes with a turn only when asked for', async () => {
    const seen: (RequestInit | undefined)[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => { seen.push(init); return new Response('', { status: 500 }); }) as typeof fetch;
    for await (const _ of fetchTurn('http://service', fetcher)(request, new AbortController().signal)) { /* drained */ }
    for await (const _ of fetchTurn('http://service', fetcher, 'include')(request, new AbortController().signal)) { /* drained */ }
    expect(seen.map((init) => init?.credentials)).toEqual([undefined, 'include']);
  });

  const collect = async (fetcher: typeof fetch) => { const seen: TurnEvent[] = []; for await (const event of fetchTurn('http://service', fetcher)(request, new AbortController().signal)) seen.push(event); return seen; };
  // One chunk a read: a stream that errors with chunks still queued drops them, which is not what a network does.
  const streamOf = (chunks: string[], fail = false) => { const left = [...chunks]; return new Response(new ReadableStream<Uint8Array>({ pull(controller) { const chunk = left.shift(); if (chunk !== undefined) controller.enqueue(new TextEncoder().encode(chunk)); else if (fail) controller.error(new Error('reset')); else controller.close(); } }), { status: 200 }); };

  test('no answer at all is UPSTREAM_UNAVAILABLE', async () => {
    const seen = await collect((async () => { throw new TypeError('failed to fetch'); }) as unknown as typeof fetch);
    expect(seen).toEqual([{ event: 'error', data: { code: 'UPSTREAM_UNAVAILABLE', message: 'The agent service could not be reached.', retryable: true } }]);
  });

  test('a stream that breaks after some text is STREAM_DROPPED', async () => {
    const seen = await collect((async () => streamOf(['event: text\ndata: {"text":"Reading"}\n\n'], true)) as unknown as typeof fetch);
    expect(seen.map((event) => event.event)).toEqual(['text', 'error']);
    expect(seen[1].data).toMatchObject({ code: 'STREAM_DROPPED', retryable: true });
  });

  test('a stream that closes before its reply is STREAM_DROPPED', async () => {
    const seen = await collect((async () => streamOf(['event: text\ndata: {"text":"Reading"}\n\n'])) as unknown as typeof fetch);
    expect(seen.at(-1)!.data).toMatchObject({ code: 'STREAM_DROPPED' });
  });

  test('an error the service sends keeps its fields', async () => {
    const body = { error: { code: 'RATE_LIMITED', message: 'Slow down.', retryable: true, retryAfterSeconds: 18 } };
    const seen = await collect((async () => new Response(JSON.stringify(body), { status: 429 })) as unknown as typeof fetch);
    expect(seen as unknown).toEqual([{ event: 'error', data: body.error }]);
  });

  test('the id the service gave a request it refused reaches the page, whether it refused at once or in the stream', async () => {
    const refusal = { error: { code: 'INVALID_REQUEST', message: 'messages must be a nonempty array.', retryable: false, requestId: '3f9a1c2e' } };
    const atOnce = await collect((async () => new Response(JSON.stringify(refusal), { status: 400 })) as unknown as typeof fetch);
    expect((atOnce[0]!.data as TurnError).requestId).toBe('3f9a1c2e');
    const late = await collect((async () => streamOf(['event: text\ndata: {"text":"Reading"}\n\n', 'event: error\ndata: {"code":"UPSTREAM_UNAVAILABLE","message":"The model could not be reached. Try again.","retryable":true,"requestId":"77aa00bb"}\n\n'])) as unknown as typeof fetch);
    expect((late.at(-1)!.data as TurnError).requestId).toBe('77aa00bb');
  });

  test('the loop hands the id on with the error that ended the message', async () => {
    const ended: TurnError[] = [];
    const chat = new AgentChat({
      callTool: async () => ({ ok: true, data: {} }),
      turn: async function* () { yield { event: 'error', data: { code: 'REFUSED', message: 'The model declined this request.', retryable: false, requestId: 'c0ffee12' } } as TurnEvent; },
      tools: pinnedDescriptors(toolDescriptors),
      checkpoint: new CheckpointLog(() => ({ scratch: [], activeId: null, activeFile: null, sourceImages: {}, moduleFaces: {} })),
      confirm: async () => true,
      emit: (event) => { if (event.type === 'end' && event.error) ended.push(event.error); },
    });
    expect(await chat.send('Build a half adder.', new AbortController().signal)).toBe('error');
    expect(ended).toEqual([{ code: 'REFUSED', message: 'The model declined this request.', retryable: false, requestId: 'c0ffee12' }]);
  });

  test('a failure the page makes itself has no id: the service never saw the request', async () => {
    const unreachable = await collect((async () => { throw new TypeError('failed to fetch'); }) as unknown as typeof fetch);
    const dropped = await collect((async () => streamOf(['event: text\ndata: {"text":"Reading"}\n\n'], true)) as unknown as typeof fetch);
    for (const seen of [unreachable, dropped]) expect('requestId' in (seen.at(-1)!.data as object)).toBe(false);
  });
});

describe('taking back a message the model never answered', () => {
  const chatWith = (turn: (request: TurnRequest) => TurnEvent[], seed?: string) => {
    const checkpoint = new CheckpointLog(() => ({ scratch: [], activeId: null, activeFile: null, sourceImages: {}, moduleFaces: {} }));
    return new AgentChat({ callTool: async () => ({ ok: true, data: {} }), turn: async function* (request) { yield* turn(request); }, tools: pinnedDescriptors(toolDescriptors), checkpoint, confirm: async () => true }, seed ? { seed } : {});
  };
  const blocked: TurnEvent[] = [{ event: 'error', data: { code: 'DAILY_LIMIT', message: 'limit', retryable: false } }];
  const answer = (text: string): TurnEvent[] => [{ event: 'message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] }, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: 'm', costUsd: 0 } }];
  const signal = () => new AbortController().signal;

  test('a blocked first message leaves the conversation empty, and the next send is whole', async () => {
    const requests: TurnRequest[] = [];
    const replies = [blocked, answer('Hello.')];
    const chat = chatWith((request) => { requests.push(JSON.parse(JSON.stringify(request))); return replies.shift()!; }, 'NOTE');
    expect(await chat.send('First try.', signal())).toBe('error');
    expect(chat.withdraw()).toBe(true);
    expect(chat.messages).toHaveLength(0);
    expect(await chat.send('Second try.', signal())).toBe('done');
    // The note a new chat opens with is there once, and the withdrawn text is not.
    expect(requests[1].messages[0].content).toEqual([{ type: 'text', text: 'NOTE' }, { type: 'text', text: 'Second try.' }]);
  });

  test('a blocked later message is taken back and the earlier exchange stands', async () => {
    const replies = [answer('Hello.'), blocked];
    const chat = chatWith(() => replies.shift()!);
    await chat.send('Hi.', signal());
    await chat.send('More.', signal());
    expect(chat.withdraw()).toBe(true);
    expect(chat.messages).toHaveLength(2);
    expect(chat.messages.at(-1)!.role).toBe('assistant');
    // There is nothing more to take back.
    expect(chat.withdraw()).toBe(false);
  });
});
