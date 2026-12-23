// Where a project's chat is kept between visits and across a reload.
//
// One record per project, in an IndexedDB database of its own: a chat may be
// as large as the whole project store, and must never make a project save
// fail. A record holds the transcript as the panel drew it, the current
// conversation exactly as the model must be sent it, and the open checkpoint,
// so Revert still works after a reload. The conversations of chats a
// hand-over closed are not kept: they are never sent again, and their
// transcripts stay readable.
//
// All records together stay under one cap. What goes first when they do not
// fit is decided by `fit`, which is pure so it can be tested without a browser.
import type { StoredCheckpoint } from './checkpoint.ts';
import type { TurnMessage } from './turn-protocol.ts';

/** One element of the transcript: enough to draw it again. */
export interface TranscriptNode { tag: string; cls?: string; data?: Record<string, string>; text?: string; kids?: TranscriptNode[] }

export interface StoredChat {
  /** The project the chat belongs to. */
  id: string;
  /** Epoch ms of the last save: the key the oldest-first order sorts on. */
  updatedAt: number;
  transcript: TranscriptNode[];
  /** The cost line under the composer. */
  meta: { rounds: number; cost: number; priced: boolean };
  /** The current chat's conversation, unedited. */
  messages: TurnMessage[];
  checkpoint: StoredCheckpoint | null;
  /** True when it was saved while a turn was running: a reload found it in the middle of a reply. */
  running: boolean;
  /** Set when the checkpoint was dropped to make room: the change stands, and the reader is told. */
  checkpointDropped?: boolean;
  /** Set when the start of the transcript was dropped to make room. */
  trimmed?: boolean;
}

/** The cap on all stored chats together. */
export const CHAT_STORE_BYTES = 2 * 1024 * 1024;

const encoder = new TextEncoder();
export const chatBytes = (chat: StoredChat): number => encoder.encode(JSON.stringify(chat)).length;

const isDivider = (node: TranscriptNode) => (node.cls ?? '').split(' ').includes('pg-chat-divider');
const isStep = (node: TranscriptNode) => (node.cls ?? '').split(' ').includes('pg-chat-step');

/**
 * Make the chats fit under `cap`, dropping in this order and stopping as soon
 * as they fit:
 *
 *   1. the transcripts of other projects, oldest first
 *   2. the conversations of other projects, oldest first
 *   3. the checkpoints of other projects, oldest first (the change stands)
 *   4. the open project's transcript before its last hand-over, oldest chat first
 *   5. the oldest tool steps of the open project's current transcript
 *
 * The open project's conversation and checkpoint are never dropped. When
 * those two alone do not fit, `fits` is false and the caller keeps that chat
 * in memory.
 */
export function fit(chats: StoredChat[], openId: string, cap: number): { chats: StoredChat[]; fits: boolean } {
  const all = chats.map((chat) => structuredClone(chat));
  const sizes = new Map(all.map((chat) => [chat.id, chatBytes(chat)]));
  let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const resize = (chat: StoredChat) => { const size = chatBytes(chat); total += size - (sizes.get(chat.id) ?? 0); sizes.set(chat.id, size); };
  const others = all.filter((chat) => chat.id !== openId).sort((a, b) => a.updatedAt - b.updatedAt);
  const open = all.find((chat) => chat.id === openId);

  for (const chat of others) { if (total <= cap) break; if (chat.transcript.length) { chat.transcript = []; chat.trimmed = true; resize(chat); } }
  for (const chat of others) { if (total <= cap) break; if (chat.messages.length) { chat.messages = []; chat.running = false; resize(chat); } }
  for (const chat of others) { if (total <= cap) break; if (chat.checkpoint) { chat.checkpoint = null; chat.checkpointDropped = true; resize(chat); } }
  if (open) {
    while (total > cap) {
      const divider = open.transcript.findIndex(isDivider);
      if (divider < 0) break;
      open.transcript.splice(0, divider + 1);
      open.trimmed = true;
      resize(open);
    }
    while (total > cap) {
      const step = open.transcript.findIndex(isStep);
      if (step < 0) break;
      // A step at a time would measure the whole chat for every one: take a batch.
      let taken = 0;
      open.transcript = open.transcript.filter((node) => !(isStep(node) && taken++ < 16));
      open.trimmed = true;
      resize(open);
    }
    if (total > cap && open.transcript.length) { open.transcript = []; open.trimmed = true; resize(open); }
  }
  // A record with nothing left to say is not kept.
  const kept = all.filter((chat) => chat.id === openId || chat.transcript.length > 0 || chat.messages.length > 0 || chat.checkpoint !== null || chat.checkpointDropped === true);
  return { chats: kept, fits: total <= cap };
}

/** Where the records live. */
export interface ChatBackend {
  all(): Promise<StoredChat[]>;
  put(chat: StoredChat): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Records in memory: for a page whose chats are not to be kept, and for tests. */
export function memoryBackend(): ChatBackend & { records: Map<string, StoredChat> } {
  const records = new Map<string, StoredChat>();
  return {
    records,
    all: async () => [...records.values()].map((chat) => structuredClone(chat)),
    put: async (chat) => { records.set(chat.id, structuredClone(chat)); },
    delete: async (id) => { records.delete(id); },
  };
}

const DB = 'circ-agent-chats';
const STORE = 'chats';

/** Records in IndexedDB, or null where the browser has none to offer. */
export function indexedDbBackend(factory: IDBFactory | undefined = globalThis.indexedDB): ChatBackend | null {
  if (!factory) return null;
  let opening: Promise<IDBDatabase> | null = null;
  const database = () => (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE, { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error ?? new Error('The chat store could not be opened.')); };
    request.onblocked = () => { opening = null; reject(new Error('The chat store is blocked by another tab.')); };
  }));
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await database();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = work(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error ?? request.error ?? new Error('The chat store refused the write.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('The chat store refused the write.'));
    });
  };
  return {
    all: () => run('readonly', (store) => store.getAll() as IDBRequest<StoredChat[]>),
    put: async (chat) => { await run('readwrite', (store) => store.put(chat)); },
    delete: async (id) => { await run('readwrite', (store) => store.delete(id)); },
  };
}

/**
 * The stored chats, kept under the cap. `save` answers `stored` or `memory`:
 * `memory` when the chat could not be kept (it does not fit even alone, or
 * the browser refused), in which case it is held here until the page goes.
 */
export class ChatStore {
  /** Chats that could not be stored, so a switch away and back within the page still finds them. */
  private readonly unsaved = new Map<string, StoredChat>();

  constructor(private readonly backend: ChatBackend, private readonly cap = CHAT_STORE_BYTES) {}

  async load(id: string): Promise<StoredChat | null> {
    const held = this.unsaved.get(id);
    if (held) return structuredClone(held);
    try { return (await this.backend.all()).find((chat) => chat.id === id) ?? null; } catch { return null; }
  }

  async save(chat: StoredChat): Promise<'stored' | 'memory'> {
    try {
      const before = await this.backend.all();
      const result = fit([...before.filter((other) => other.id !== chat.id), chat], chat.id, this.cap);
      if (!result.fits) throw new Error('The chat does not fit.');
      const after = new Map(result.chats.map((kept) => [kept.id, kept]));
      for (const old of before) if (!after.has(old.id)) await this.backend.delete(old.id);
      const was = new Map(before.map((old) => [old.id, JSON.stringify(old)]));
      for (const kept of result.chats) if (was.get(kept.id) !== JSON.stringify(kept)) await this.backend.put(kept);
      this.unsaved.delete(chat.id);
      return 'stored';
    } catch {
      // What is stored for this project is now behind what the reader sees: better none than an old one.
      try { await this.backend.delete(chat.id); } catch { /* the store is not answering at all */ }
      this.unsaved.set(chat.id, structuredClone(chat));
      return 'memory';
    }
  }

  /** Remove every stored chat `keep` does not answer for. */
  async prune(keep: (id: string) => boolean): Promise<void> {
    for (const id of [...this.unsaved.keys()]) if (!keep(id)) this.unsaved.delete(id);
    try { for (const chat of await this.backend.all()) if (!keep(chat.id)) await this.backend.delete(chat.id); } catch { /* nothing to prune in */ }
  }

  async remove(id: string): Promise<void> {
    this.unsaved.delete(id);
    try { await this.backend.delete(id); } catch { /* nothing stored, or nothing to store in */ }
  }
}

/** A conversation as a reload found it, cut back to where it can go on from:
 *  a reply whose tool calls never got their results is dropped. `retry` says
 *  the reader's message is still owed an answer. */
export function resumable(messages: TurnMessage[]): { messages: TurnMessage[]; retry: boolean } {
  const kept = structuredClone(messages);
  const last = kept.at(-1);
  if (last?.role === 'assistant' && last.content.some((block) => block.type === 'tool_use')) kept.pop();
  return { messages: kept, retry: kept.at(-1)?.role === 'user' };
}
