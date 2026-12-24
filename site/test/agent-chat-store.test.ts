// Where chats are kept: what is dropped when they do not fit, what a reload
// finds, and that one tab owns a project's chat at a time.
import { describe, expect, test } from 'bun:test';
import { CHAT_STORE_BYTES, ChatStore, chatBytes, fit, memoryBackend, resumable, type ChatBackend, type StoredChat, type TranscriptNode } from '../src/scripts/agent/chat-store.ts';
import { chatLockName, fakeLocks } from '../src/scripts/agent/tab-lock.ts';
import { createScratch, newScratchId } from '../src/utils/playground-store.ts';
import type { TurnMessage } from '../src/scripts/agent/turn-protocol.ts';

const msg = (text: string): TranscriptNode => ({ tag: 'p', cls: 'pg-chat-msg', text });
const step = (text: string): TranscriptNode => ({ tag: 'p', cls: 'pg-chat-step', text });
const divider: TranscriptNode = { tag: 'div', cls: 'pg-chat-divider', text: 'Continued in a new chat' };
const said = (role: 'user' | 'assistant', text: string): TurnMessage => ({ role, content: [{ type: 'text', text }] }) as TurnMessage;
const checkpoint = { before: { scratch: [], activeId: null, activeFile: null, sourceImages: {}, moduleFaces: {} }, agentLeft: { scratch: [], activeId: null, activeFile: null, sourceImages: {}, moduleFaces: {} }, owned: ['scratch:a'], places: [], userEdited: false } as StoredChat['checkpoint'];
const chat = (id: string, updatedAt: number, more: Partial<StoredChat> = {}): StoredChat => ({ id, updatedAt, transcript: [msg('x'.repeat(2000))], meta: { rounds: 1, cost: 0, priced: true }, messages: [said('user', 'y'.repeat(2000))], checkpoint: null, running: false, ...more });
const total = (chats: StoredChat[]) => chats.reduce((sum, one) => sum + chatBytes(one), 0);
const by = (chats: StoredChat[], id: string) => chats.find((one) => one.id === id)!;

describe('what is dropped when the chats do not fit', () => {
  test('the cap is 2 MiB, and chats under it are left as they are', () => {
    expect(CHAT_STORE_BYTES).toBe(2 * 1024 * 1024);
    const chats = [chat('a', 1), chat('b', 2), chat('open', 3)];
    expect(fit(chats, 'open', CHAT_STORE_BYTES)).toEqual({ chats, fits: true });
  });

  test('first the transcripts of other projects, oldest first', () => {
    const chats = [chat('newer', 2), chat('older', 1), chat('open', 3)];
    const out = fit(chats, 'open', total(chats) - 100);
    expect(out.fits).toBe(true);
    expect(by(out.chats, 'older').transcript).toEqual([]);
    expect(by(out.chats, 'older').trimmed).toBe(true);
    expect(by(out.chats, 'older').messages).toHaveLength(1);
    expect(by(out.chats, 'newer')).toEqual(chats[0]);
    expect(by(out.chats, 'open')).toEqual(chats[2]);
  });

  test('then their conversations, then their checkpoints, and a dropped checkpoint is remembered', () => {
    const chats = [chat('older', 1, { checkpoint }), chat('newer', 2, { checkpoint }), chat('open', 3, { checkpoint })];
    const noTranscripts = total(chats.map((one) => (one.id === 'open' ? one : { ...one, transcript: [], trimmed: true })));
    const conversations = fit(chats, 'open', noTranscripts - 100);
    expect(by(conversations.chats, 'older').messages).toEqual([]);
    expect(by(conversations.chats, 'older').checkpoint).not.toBeNull();
    expect(by(conversations.chats, 'newer').messages).toHaveLength(1);
    const open = chatBytes(chats[2]);
    const checkpoints = fit(chats, 'open', open + 600);
    expect(checkpoints.fits).toBe(true);
    expect(by(checkpoints.chats, 'older')).toMatchObject({ transcript: [], messages: [], checkpoint: null, checkpointDropped: true });
    // The open project is whole to the end.
    expect(by(checkpoints.chats, 'open')).toEqual(chats[2]);
  });

  test('then the open project\'s transcript before its last hand-over, oldest chat first', () => {
    const open = chat('open', 3, { transcript: [msg('first chat '.repeat(300)), divider, msg('second chat '.repeat(300)), divider, msg('current')] });
    const out = fit([open], 'open', chatBytes(open) - 100);
    expect(out.fits).toBe(true);
    expect(out.chats[0].transcript.map((node) => node.text?.slice(0, 11))).toEqual(['second chat', 'Continued i', 'current']);
    expect(out.chats[0].trimmed).toBe(true);
    expect(out.chats[0].messages).toEqual(open.messages);
  });

  test('then the oldest tool steps of the current transcript, and never the conversation or the checkpoint', () => {
    const steps = Array.from({ length: 40 }, (_, i) => step(`step ${i} ${'s'.repeat(200)}`));
    const open = chat('open', 3, { transcript: [msg('asked'), ...steps, msg('answered')], checkpoint });
    const out = fit([open], 'open', chatBytes(open) - 1000);
    expect(out.fits).toBe(true);
    const kept = out.chats[0];
    expect(kept.transcript[0].text).toBe('asked');
    expect(kept.transcript.at(-1)!.text).toBe('answered');
    expect(kept.transcript.filter((node) => node.cls === 'pg-chat-step')[0].text!.startsWith('step 16 ')).toBe(true);
    expect(kept.messages).toEqual(open.messages);
    expect(kept.checkpoint).toEqual(checkpoint);
  });

  test('a conversation and checkpoint that do not fit alone are not cut: the chat stays in memory', () => {
    const open = chat('open', 3, { checkpoint });
    const out = fit([chat('other', 1), open], 'open', 500);
    expect(out.fits).toBe(false);
    expect(by(out.chats, 'open').messages).toEqual(open.messages);
    expect(by(out.chats, 'open').checkpoint).toEqual(checkpoint);
  });
});

describe('the store', () => {
  test('a saved chat is what a reload loads', async () => {
    const backend = memoryBackend();
    const one = chat('scratch:a', 1, { checkpoint, running: true });
    expect(await new ChatStore(backend).save(one)).toBe('stored');
    // A new store over the same records: the page was reloaded.
    expect(await new ChatStore(backend).load('scratch:a')).toEqual(one);
    expect(await new ChatStore(backend).load('scratch:b')).toBeNull();
  });

  test('saving one project\'s chat makes room at the cost of the oldest other', async () => {
    const backend = memoryBackend();
    const store = new ChatStore(backend, 3 * chatBytes(chat('a', 1)) - 200);
    await store.save(chat('a', 1));
    await store.save(chat('b', 2));
    await store.save(chat('c', 3));
    expect((await store.load('a'))!.transcript).toEqual([]);
    expect((await store.load('b'))!.transcript).toHaveLength(1);
    expect((await store.load('c'))!.transcript).toHaveLength(1);
  });

  test('a chat that cannot be stored is said to be in memory, is found again in this page, and nothing stale is left behind', async () => {
    const backend = memoryBackend();
    const store = new ChatStore(backend, chatBytes(chat('a', 1)) + 50);
    expect(await store.save(chat('a', 1))).toBe('stored');
    const grown = chat('a', 2, { messages: [said('user', 'z'.repeat(9000))] });
    expect(await store.save(grown)).toBe('memory');
    expect(await store.load('a')).toEqual(grown);
    expect(backend.records.has('a')).toBe(false);
    expect(await new ChatStore(backend).load('a')).toBeNull();
  });

  test('a browser that refuses the write is the same case', async () => {
    const refusing: ChatBackend = { all: async () => [], put: async () => { throw new DOMException('full', 'QuotaExceededError'); }, delete: async () => undefined };
    const store = new ChatStore(refusing);
    expect(await store.save(chat('a', 1))).toBe('memory');
    expect((await store.load('a'))!.id).toBe('a');
  });

  test('a removed chat is gone, and pruning removes the chats of projects that are gone', async () => {
    const backend = memoryBackend();
    const store = new ChatStore(backend);
    await store.save(chat('scratch:a', 1));
    await store.save(chat('scratch:b', 2));
    await store.save(chat('example:half-adder', 3));
    await store.prune((id) => !id.startsWith('scratch:') || id === 'scratch:b');
    expect([...backend.records.keys()].sort()).toEqual(['example:half-adder', 'scratch:b']);
    await store.remove('scratch:b');
    expect(await store.load('scratch:b')).toBeNull();
  });
});

describe('a conversation a reload found in the middle of a reply', () => {
  const toolUse = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'circ_get_status', input: {} }] } as TurnMessage;
  const results = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '{}' }] } as TurnMessage;

  test('a reply whose tool calls got no results is dropped, and the message is owed an answer', () => {
    const out = resumable([said('user', 'Fix it.'), toolUse]);
    expect(out.messages).toEqual([said('user', 'Fix it.')]);
    expect(out.retry).toBe(true);
  });

  test('a round that was complete stands, and the next call continues from its results', () => {
    const out = resumable([said('user', 'Fix it.'), toolUse, results]);
    expect(out.messages).toHaveLength(3);
    expect(out.retry).toBe(true);
  });

  test('a conversation that ended on an answer needs nothing', () => {
    const whole = [said('user', 'Hi.'), said('assistant', 'Hello.')];
    expect(resumable(whole)).toEqual({ messages: whole, retry: false });
  });
});

describe('one tab owns a project\'s chat', () => {
  test('the second tab is refused, waits, and gets the chat when the first lets go', async () => {
    const browser = fakeLocks();
    const first = browser.tab();
    const second = browser.tab();
    const name = chatLockName('scratch:a');
    const held = await first.take(name);
    expect(held).not.toBeNull();
    expect(await second.take(name)).toBeNull();
    let granted = false;
    second.wait(name, () => { granted = true; });
    expect(granted).toBe(false);
    held!.release();
    expect(granted).toBe(true);
    // Now the first is the one refused.
    expect(await first.take(name)).toBeNull();
  });

  test('a lock is per project: two tabs on different projects do not meet', async () => {
    const browser = fakeLocks();
    expect(await browser.tab().take(chatLockName('scratch:a'))).not.toBeNull();
    expect(await browser.tab().take(chatLockName('scratch:b'))).not.toBeNull();
  });

  test('a tab that stops waiting is not handed the chat later', async () => {
    const browser = fakeLocks();
    const first = browser.tab();
    const second = browser.tab();
    const held = await first.take('n');
    let granted = false;
    const stop = second.wait('n', () => { granted = true; });
    stop();
    held!.release();
    expect(granted).toBe(false);
    expect(await first.take('n')).not.toBeNull();
  });
});

describe('a project the agent just made has no stored chat', () => {
  test('its id is new: made from the time and a random part, and never one a stored chat is under', async () => {
    const store = new ChatStore(memoryBackend());
    let list: ReturnType<typeof createScratch>['list'] = [];
    for (let i = 0; i < 16; i += 1) {
      const made = createScratch(list, { name: 'Counter', source: 'input a\n', now: 1000 + i });
      list = made.list;
      await store.save(chat(made.created!.id, i));
    }
    const next = createScratch(list, { name: 'Counter', source: 'input a\n', now: 1016 });
    expect(await store.load(next.created!.id)).toBeNull();
    // Even at the same instant the random part tells two apart.
    expect(newScratchId(5, () => 0.25)).not.toBe(newScratchId(5, () => 0.75));
    expect(newScratchId(5)).toMatch(/^scratch:/);
  });
});
