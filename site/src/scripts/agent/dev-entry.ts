// The embedded agent in a development page, without a panel: one object on
// `window` that the eval harness and the page-level checks drive, and that the
// panel will sit on. Loaded by a dynamic import that only a dev server with
// `CIRC_AGENT_URL` set reaches; no production build contains this module.
import { toolDescriptors } from '../agent-tools/catalogue.ts';
import type { PlaygroundPageApi } from '../playground-contract.ts';
import { ChatStore, indexedDbBackend, memoryBackend, resumable, type StoredChat, type TranscriptNode } from './chat-store.ts';
import { CheckpointLog, type CheckpointDetails, type CheckpointSummary, type Checkpointed } from './checkpoint.ts';
import type { Confirmation } from './confirm.ts';
import type { EndReason, LoopEvent, OpenProject, ToolOutcome } from './loop.ts';
import { AgentSession, type Handover } from './session.ts';
import { pinnedDescriptors } from './model-tools.ts';
import { describeResult, lineDelta, touchedFiles } from './steps.ts';
import { uniqueName } from '../../utils/playground-store.ts';
import { openProject } from './open-project.ts';
import { browserLocks, chatLockName, type Held, type TabLocks } from './tab-lock.ts';
import type { Auth } from './auth.ts';
import { watchUsage } from './usage-watch.ts';
import { mountPanel } from './panel.ts';
import { fetchTurn } from './transport.ts';
import type { TurnError, TurnErrorCode, TurnEvent, TurnMessage, TurnRequest } from './turn-protocol.ts';

export type HandoverEvent = { phase: 'writing' } | ({ phase: 'done' } & Handover);

/** What the Keep and Revert card lists, told to the panel when it may have
 *  changed by the agent's doing: a message ended, a stored chat was opened,
 *  the checkpoint was kept or reverted. `details` is null when there is
 *  nothing to keep or revert. It is the page's own event: nothing of it goes
 *  to the service. The reader's later edits raise no event; ask
 *  `checkpointDetails()` when the card is drawn, as for `state()`. */
export interface CheckpointEvent { type: 'checkpoint'; details: CheckpointDetails | null }

/** The page, as the agent needs it: the stored workspace, a way to put a
 *  checkpoint back, and word of a project being opened. `before` is asked
 *  ahead of a switch to another project and may refuse it, calling `proceed`
 *  later to go through with it; `after` is told once another project is open. */
export interface AgentHost {
  read(): Checkpointed;
  restore(checkpoint: Checkpointed): void;
  watch?(hooks: { before(id: string, name: string, proceed: () => void): boolean; after(id: string): void }): void;
}

/** What the panel shows for a project's chat when it is opened. */
export interface PanelView {
  transcript: TranscriptNode[];
  meta: StoredChat['meta'];
  /** The start of the transcript was dropped to make room. */
  trimmed: boolean;
  /** The undo point was dropped to make room: the change stands. */
  checkpointDropped: boolean;
  /** A reload found the chat in the middle of a reply, and the message is still owed an answer. */
  interrupted: boolean;
  /** The chat that was on screen came here with a Revert and could not stay: another tab has this project's chat. */
  notKept?: boolean;
}

/** What the panel does for the agent: hand over its transcript to be stored,
 *  draw a stored one, and ask before a running turn is stopped for a switch. */
export interface PanelHooks {
  take(): Pick<PanelView, 'transcript' | 'meta'>;
  show(view: PanelView): void;
  /** The agent came to a project that had a chat of its own: that chat's transcript goes above this one, over a divider. */
  earlier(transcript: TranscriptNode[]): void;
  askSwitch(name: string): Promise<boolean>;
}

export interface DevAgent {
  send(text: string): Promise<EndReason>;
  retry(): Promise<EndReason>;
  stop(): void;
  /** Accept what the agent changed. */
  keep(): void;
  /** Undo what the agent changed. When the reader edited too, nothing is
   *  undone unless `discardReaderChanges` is set: the caller must have warned. */
  revert(options?: { discardReaderChanges?: boolean }): { reverted: boolean; readerChanges: boolean };
  /** Forget the conversation. The open checkpoint, if any, stays open. */
  newChat(): void;
  /** Set how a chat that reaches its limit ends, and where the limit is, and
   *  start a new conversation with it. Hand-over is on where the panel is
   *  mounted and off without it, until this says otherwise; the eval harness
   *  sets it for every run and lowers the limit to force one. An option left
   *  out keeps its value, but for the limit, which goes back to the default.
   *  `showNotes` is for development: the panel then shows each hand-over
   *  note, folded, under its divider. It is off by default. `persist` says
   *  whether chats are stored across a reload: on where the panel is mounted,
   *  and the eval harness turns it off so no run reads another's chat. */
  configure(options: { handover?: boolean; promptLimit?: number; showNotes?: boolean; persist?: boolean }): void;
  /** Take back the last message if the model never answered it, so a blocked
   *  message can be sent again later. False when there was nothing to take back. */
  withdraw(): boolean;
  /** Development only: make the next call to the turn service fail with this
   *  code, at once or after some text has streamed, without reaching the
   *  service. It is how each blocked and connection state is shown on demand.
   *  `after: 'change'` lets calls through to the service until the agent has
   *  changed the project in this message, then fails the call that follows:
   *  it is how a refusal that leaves changes applied is shown. `requestId`
   *  puts an id on the error, as the service does. */
  failNext(code: TurnErrorCode, options?: { retryAfterSeconds?: number; resetsAt?: string; after?: 'start' | 'text' | 'change'; message?: string; requestId?: string }): void;
  /** Development only: show the panel as the hosted build does, with no
   *  badge and no cost in its footer. It changes nothing else: turns still
   *  go where they went. */
  poseHosted(on?: boolean): void;
  /** Development only: hold the next call back this long, as a service that is waking does. */
  delayNext(ms: number): void;
  /** End the current chat before the next message (`before`), on that
   *  message's first model call (`during`), or on its first model call after
   *  an edit was applied (`after_edit`), so the eval harness can place a hand-over. */
  forceHandover(when: 'before' | 'during' | 'after_edit'): void;
  /** Every hand-over since the page loaded, oldest first. */
  readonly handovers: Handover[];
  /** Told when a chat starts to close (`writing`: its note is being written)
   *  and when the new chat has taken its place (`done`). */
  onHandover(listener: (event: HandoverEvent) => void): () => void;
  /** The conversations of the chats a hand-over closed, oldest first. */
  closedChats(): unknown[][];
  /** What the open checkpoint would keep or revert, file by file: the agent's
   *  changes, and the reader's own under `reader`. Null when nothing is open,
   *  or the chat is another tab's. Lines are counted when this is called. */
  checkpointDetails(): CheckpointDetails | null;
  /** Told what `checkpointDetails()` gives, at the moments `CheckpointEvent`
   *  names. Nothing is computed or told unless a panel is attached. */
  onCheckpoint(listener: (event: CheckpointEvent) => void): () => void;
  /** The panel's side of storing and switching chats. */
  attachPanel(hooks: PanelHooks): void;
  /** Sign-in, when the page was given one. In development it is the stand-in: off unless `auth.enable()` is called, and it never reaches the service. In the hosted build it is the real one. */
  readonly auth?: Auth;
  /** What the panel's head calls this page, beside its title. Null in a build made for the hosted service. */
  readonly badge: string | null;
  /** Resolves when the open project's stored chat, if any, has been loaded. */
  ready(): Promise<void>;
  /** Told when anything `state()` reports about the chat's place changes: the project, its owner, where it is kept. */
  onChange(listener: () => void): () => void;
  /** `project` is the project the chat belongs to. `readOnly` is true while
   *  another tab owns that chat. `kept` says where it is: `stored` across a
   *  reload, or `memory` when it could not be stored. */
  /** `hosted` is true in a build made for the hosted service, and on the development page while it poses as one. */
  state(): { hosted: boolean; busy: boolean; full: boolean; handover: boolean; showNotes: boolean; project: string; readOnly: boolean; loading: boolean; kept: 'stored' | 'memory'; messages: number; chats: number; checkpoint: { open: boolean; readerChanges: boolean; summary: CheckpointSummary | null } };
  /** Every loop event since the page loaded, oldest first. */
  readonly events: LoopEvent[];
  on(listener: (event: LoopEvent) => void): () => void;
  /** Replace how the reader is asked. The default is the browser's own dialog. */
  confirmWith(ask: (confirmation: Confirmation) => Promise<boolean>): void;
  /** The open project, and whether it is untouched. Null when the page cannot say. */
  project(): Promise<OpenProject | null>;
}

/** The assertion on a project the agent just made: it has no stored chat, because its id is new. */
export function newChatAt(id: string, born: ReadonlySet<string>, found: boolean): boolean { return !(born.has(id) && found); }

const describe = (confirmation: Confirmation): string => confirmation.kind === 'delete_files'
  ? `The agent wants to delete ${confirmation.files.join(', ')}. Allow it?`
  : `The agent wants to create a new project "${confirmation.name}"${confirmation.files.length ? ` with ${confirmation.files.join(', ')}` : ''}. Allow it?`;

/** `auth` is the page's sign-in: the stand-in in development, the real one
 *  in the hosted build. This module makes neither, so that the hosted build
 *  holds no stand-in. `credentials` and `expose` are the hosted build's
 *  (`entry.ts`): the session cookie goes with each turn, and the agent is not
 *  put on `window`. `badge` is the development page's: the word beside the
 *  panel's title. */
export function installAgent(options: { url: string; host: AgentHost; page: PlaygroundPageApi; panel?: HTMLElement | null; store?: ChatStore; locks?: TabLocks | null; credentials?: RequestCredentials; auth?: Auth | null; expose?: boolean; badge?: string }): DevAgent {
  const { host, page } = options;
  const events: LoopEvent[] = [];
  const listeners = new Set<(event: LoopEvent) => void>();
  const changeListeners = new Set<() => void>();
  const changed = () => { for (const listener of changeListeners) listener(); };
  let ask = async (confirmation: Confirmation): Promise<boolean> => window.confirm(describe(confirmation));
  let stopper = new AbortController();
  // The two development hooks sit in front of the transport: one call fails or waits, then it is itself again.
  const real = fetchTurn(options.url.replace(/\/+$/, ''), fetch, options.credentials);
  let failing: { error: TurnError; after: 'start' | 'text' | 'change' } | null = null;
  /** Whether the agent has changed the project since `failNext` was called. */
  let changedSinceHook = false;
  let posing = false;
  let delay = 0;
  const RETRYABLE = new Set<TurnErrorCode>(['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE', 'STREAM_DROPPED', 'INTERNAL_ERROR']);
  const turn = async function* (request: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
    const wait = delay;
    delay = 0;
    if (wait > 0) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    if (signal.aborted) return;
    const fail = failing;
    // A failure that waits for a change lets the calls before it through.
    if (!fail || (fail.after === 'change' && !changedSinceHook)) { yield* real(request, signal); return; }
    failing = null;
    if (fail.after !== 'start') yield { event: 'text', data: { text: 'Reading the project. ' } };
    yield { event: 'error', data: fail.error };
  };

  // ---- one chat per project ----
  // The chat on screen is the open project's. Its conversation, its transcript
  // and its checkpoint are stored under the project's id, put away when the
  // reader opens another project and brought back when they return.
  const NONE = 'none';
  let projectId = host.read().activeId ?? NONE;
  let checkpoint = new CheckpointLog(host.read);
  /** Tool calls of the agent's in flight: a project opened meanwhile is its doing, not the reader's. */
  let toolsRunning = 0;
  let reverting = false;
  let panel: PanelHooks | null = null;
  // Chats are stored where a reader uses them. Without a browser lock two tabs could overwrite each other, so nothing is stored then.
  let persistOn = !!options.panel;
  const choose = (): { store: ChatStore; locks: TabLocks | null; kept: 'stored' | 'memory' } => {
    if (options.store) return { store: options.store, locks: options.locks ?? null, kept: 'stored' };
    const locks = persistOn ? browserLocks() : null;
    const backend = locks ? indexedDbBackend() : null;
    return backend ? { store: new ChatStore(backend), locks, kept: 'stored' } : { store: new ChatStore(memoryBackend()), locks: null, kept: 'memory' };
  };
  let { store, locks, kept: keptAs } = choose();
  let kept: 'stored' | 'memory' = keptAs;
  let owner: Held | null = null;
  let stopWaiting: (() => void) | null = null;
  let readOnly = false;
  let loading = false;
  /** Set by New chat while a stored chat is still loading: what was stored is not brought back. */
  let discard = false;
  /** Set when a chat arrives at a project whose chat another tab holds, until the panel has said so. */
  let notKept = false;
  let epoch = 0;
  let loaded: Promise<void> = Promise.resolve();

  /** What the tool call just made came to, for the step list: attached to its `done` event. */
  let lastResult: string | null = null;
  /** The tool a step was just drawn for, until its call is made. */
  let awaiting: string | null = null;
  /** The length of a page of each file read in parts, so the last part can say how many there were. */
  const pageSizes = new Map<string, number>();
  /** Projects the agent's own tool calls made in this page. */
  const born = new Set<string>();
  const readWhole = async (name: string): Promise<string | null> => {
    let text = '';
    let offset = 0;
    // A read from an offset names the revision its first page was read at.
    let revision: string | undefined;
    for (let pages = 0; pages < 64; pages += 1) {
      const read = await (page.callTool('circ_read_file', { name, offset, ...(revision ? { expectedSourceRevision: revision } : {}) }) as Promise<ToolOutcome>);
      if (!read.ok) return null;
      const chunk = read.data as { text: string; nextOffset: number | null; sourceRevision: string };
      text += chunk.text;
      if (chunk.nextOffset === null) return text;
      offset = chunk.nextOffset;
      revision = chunk.sourceRevision;
    }
    return null;
  };
  const deps = {
    callTool: async (name: string, input: Record<string, unknown>): Promise<ToolOutcome> => {
      // The loop makes calls of its own after a change, to check the build: only the call a step stands for gives the step its result.
      const stepped = awaiting === name;
      if (stepped) awaiting = null;
      const known = new Set(host.read().scratch.map((project) => project.id));
      // The step list says how many lines a change added and took away, so the files are read before and after. Only a panel shows it.
      const touched = panel && stepped && name === 'circ_update_project' ? touchedFiles(input) : [];
      const before = await Promise.all(touched.map((file) => readWhole(file.before)));
      toolsRunning += 1;
      let outcome: ToolOutcome;
      try { outcome = await (page.callTool(name, input) as Promise<ToolOutcome>); } finally { toolsRunning -= 1; }
      if (outcome.ok && touched.length > 0) changedSinceHook = true;
      // A project that was not there before the call is one the agent just made.
      for (const project of host.read().scratch) if (!known.has(project.id)) born.add(project.id);
      if (!outcome.ok || !panel || !stepped) return outcome;
      const delta = touched.length ? { added: 0, removed: 0 } : null;
      for (const [index, file] of touched.entries()) {
        const one = lineDelta(before[index] ?? null, file.after === null ? null : await readWhole(file.after));
        if (delta) { delta.added += one.added; delta.removed += one.removed; }
      }
      let pageSize: number | undefined;
      if (name === 'circ_read_file' && typeof input.name === 'string') {
        const chunk = outcome.data as { offset: number; endOffset: number; eof: boolean };
        pageSize = pageSizes.get(input.name);
        if (!chunk.eof) pageSizes.set(input.name, chunk.endOffset - chunk.offset);
      }
      lastResult = describeResult(name, outcome.data, { delta, pageSize });
      return outcome;
    },
    turn,
    tools: pinnedDescriptors(toolDescriptors),
    get checkpoint() { return checkpoint; },
    // The reader is told what will happen: the name the project will really have, and which project is left as it is.
    confirm: async (confirmation: Confirmation) => {
      if (confirmation.kind !== 'create_project') return ask(confirmation);
      const status = await (page.callTool('circ_get_status', {}) as Promise<ToolOutcome>);
      const stays = status.ok ? (status.data as { project?: { name?: string } }).project?.name : undefined;
      return ask({ ...confirmation, finalName: uniqueName(confirmation.name, host.read().scratch.map((project) => project.name)), ...(stays ? { stays } : {}) });
    },
    project: () => openProject(page),
    emit: (given: LoopEvent) => {
      let event = given;
      if (event.type === 'tool' && event.state === 'done' && lastResult) event = { ...event, result: lastResult };
      if (event.type === 'tool') { lastResult = null; awaiting = event.state === 'running' ? event.name : null; }
      events.push(event); for (const listener of listeners) listener(event); if (event.type !== 'text') save();
    },
  };
  const checkpointListeners = new Set<(event: CheckpointEvent) => void>();
  const detailsNow = (): CheckpointDetails | null => (!readOnly && checkpoint.open ? checkpoint.details() : null);
  /** Tell the panel what the card lists now. Lines are counted only for a panel, as for the step list. */
  const announce = (): void => {
    if (!panel || checkpointListeners.size === 0) return;
    const event: CheckpointEvent = { type: 'checkpoint', details: detailsNow() };
    for (const listener of Array.from(checkpointListeners)) listener(event);
  };
  const handovers: Handover[] = [];
  const handoverListeners = new Set<(event: HandoverEvent) => void>();
  const tell = (event: HandoverEvent) => { for (const listener of handoverListeners) listener(event); };
  // A reader in the panel is never left at a full chat: the next one opens from its notes.
  let how: { handover?: boolean; promptLimit?: number } = { handover: !!options.panel };
  let showNotes = false;
  // The session copies its dependencies when it is made, so the checkpoint of the moment is the one it keeps.
  const open = (resume?: TurnMessage[]) => new AgentSession({ ...deps, checkpoint }, how, (handover) => { handovers.push(handover); tell({ phase: 'done', ...handover }); save(); }, () => tell({ phase: 'writing' }), resume);
  let chat = open();
  const fresh = () => { stopper = new AbortController(); return stopper.signal; };

  // ---- storing ----
  let writes: Promise<unknown> = Promise.resolve();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const EMPTY_META = { rounds: 0, cost: 0, priced: true };
  /** Store the chat as it stands now. A chat with nothing in it is removed instead. */
  const saveNow = (): void => {
    if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null; }
    // A chat another tab owns, or one whose stored form is still on its way in, is not this tab's to write.
    if (readOnly || loading) return;
    const shown = panel?.take() ?? { transcript: [], meta: EMPTY_META };
    const record: StoredChat = { id: projectId, updatedAt: Date.now(), transcript: shown.transcript, meta: shown.meta, messages: structuredClone(chat.messages), checkpoint: checkpoint.store(), running: chat.busy };
    const empty = record.transcript.length === 0 && record.messages.length === 0 && record.checkpoint === null;
    const target = store;
    writes = writes.then(async () => {
      if (empty) { await target.remove(record.id); return; }
      const result = keptAs === 'memory' ? 'memory' : await target.save(record);
      if (record.id === projectId && result !== kept) { kept = result; changed(); }
    }).catch(() => undefined);
  };
  /** Store soon: after the panel has drawn what just happened, and once for a burst of events. */
  function save(): void { if (saveTimer === null) saveTimer = setTimeout(saveNow, 60); }

  // ---- opening a project's chat ----
  const letGo = () => { owner?.release(); owner = null; stopWaiting?.(); stopWaiting = null; };
  async function bring(mine: number): Promise<void> {
    const record = await store.load(projectId);
    if (mine !== epoch) return;
    loading = false;
    // Already in use (a message sent before the stored chat arrived): what is on screen stands.
    if (chat.busy || chat.messages.length > 0) { changed(); return; }
    if (discard) { discard = false; if (record) void store.remove(projectId); changed(); return; }
    const resume = record ? resumable(record.messages) : { messages: [], retry: false };
    checkpoint = new CheckpointLog(host.read);
    if (record?.checkpoint && !readOnly) checkpoint.load(record.checkpoint);
    chat = open(resume.messages);
    // A project that is gone takes its chat with it. Examples and tours are not in the list and always exist.
    const live = new Set(host.read().scratch.map((project) => project.id));
    void store.prune((id) => !id.startsWith('scratch:') || live.has(id) || id === projectId);
    panel?.show({ transcript: record?.transcript ?? [], meta: record?.meta ?? EMPTY_META, trimmed: record?.trimmed === true, checkpointDropped: record?.checkpointDropped === true, interrupted: record?.running === true && resume.retry && !readOnly, notKept });
    notKept = false;
    changed();
    announce();
  }
  /** Make `id` the project whose chat is on screen, taking its lock or waiting for it. */
  function enter(id: string): Promise<void> {
    const mine = ++epoch;
    letGo();
    projectId = id;
    readOnly = false;
    loading = true;
    kept = keptAs;
    checkpoint = new CheckpointLog(host.read);
    chat = open();
    panel?.show({ transcript: [], meta: EMPTY_META, trimmed: false, checkpointDropped: false, interrupted: false });
    changed();
    loaded = (async () => {
      if (locks) {
        const held = await locks.take(chatLockName(id));
        if (mine !== epoch) { held?.release(); return; }
        owner = held;
        if (!held) {
          readOnly = true;
          stopWaiting = locks.wait(chatLockName(id), (later) => {
            if (mine !== epoch) { later.release(); return; }
            // The other tab let go: the chat is this tab's now, as that tab last stored it.
            owner = later;
            readOnly = false;
            loading = true;
            // What this tab was reading is put down, so the chat is loaded again as it now stands.
            chat = open();
            changed();
            void bring(mine);
          });
        }
      }
      await bring(mine);
    })().catch(() => { if (mine === epoch) { loading = false; changed(); } });
    return loaded;
  }
  /** The open project changed in the course of the agent's work or of a Revert: the chat goes with it.
   *  The agent has no tool that opens a project that exists, so this is one of
   *  two things. A project it just made, or a scratch copy of an example it
   *  just edited, has a new id and no chat: `newChatAt` holds that. A Revert
   *  that returns to the project the chat left may find a chat there, if
   *  another tab wrote one meanwhile: its transcript stays readable above this
   *  one, and its open checkpoint is taken into this chat's. */
  function follow(id: string): void {
    const old = projectId;
    projectId = id;
    const mine = ++epoch;
    letGo();
    if (locks) void locks.take(chatLockName(id)).then((held) => {
      if (mine !== epoch) { held?.release(); return; }
      if (held) { owner = held; return; }
      // Another tab has that project's chat: this tab reads it, as it would had the reader opened the project.
      // The chat that came here has nowhere to be stored, and the panel says so.
      notKept = true;
      void enter(id);
    });
    const target = store;
    // Before anything is stored under the new id, what was stored there is read.
    writes = writes.then(async () => {
      await target.remove(old);
      const earlier = await target.load(id);
      if (!earlier || mine !== epoch) return;
      if (!newChatAt(id, born, true)) console.error(`circ agent: the project ${id} was just made and already had a stored chat.`);
      if (earlier.transcript.length) panel?.earlier(earlier.transcript);
      if (earlier.checkpoint) checkpoint.absorb(earlier.checkpoint);
      save();
      changed();
      announce();
    }).catch(() => undefined);
    save();
    changed();
  }
  const idle = () => new Promise<void>((resolve) => { const look = () => (chat.busy ? setTimeout(look, 20) : resolve()); look(); });
  let asking = false;
  host.watch?.({
    before: (id, name, proceed) => {
      if (id === projectId || toolsRunning > 0 || reverting || !chat.busy) return true;
      // A turn is running and the reader is leaving: it is stopped, but only on their word.
      if (!panel) { stopper.abort(); return true; }
      if (asking) return false;
      asking = true;
      void panel.askSwitch(name).then(async (yes) => { asking = false; if (!yes) return; stopper.abort(); await idle(); proceed(); });
      return false;
    },
    after: (id) => {
      if (id === projectId) return;
      if (toolsRunning > 0 || reverting) { follow(id); return; }
      if (chat.busy) stopper.abort();
      saveNow();
      void enter(id);
    },
  });
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => saveNow());

  /** Once a message is answered, a checkpoint the agent changed nothing under is closed. */
  const closing = (running: Promise<EndReason>): Promise<EndReason> => {
    const mine = checkpoint;
    void running.catch(() => undefined).then(() => { if (!chat.busy) { mine.endTurn(); save(); changed(); announce(); } });
    return running;
  };
  const agent: DevAgent = {
    send: (text) => { if (readOnly) return Promise.reject(new Error("This project's chat is open in another tab.")); const running = chat.send(text, fresh()); save(); return closing(running); },
    retry: () => { if (readOnly) return Promise.reject(new Error("This project's chat is open in another tab.")); return closing(chat.retry(fresh())); },
    stop: () => stopper.abort(),
    keep: () => { checkpoint.keep(); save(); announce(); },
    revert: ({ discardReaderChanges = false } = {}) => {
      if (chat.busy) return { reverted: false, readerChanges: checkpoint.userChanged };
      const readerChanges = checkpoint.userChanged;
      if (readerChanges && !discardReaderChanges) return { reverted: false, readerChanges };
      const target = checkpoint.revert();
      // Putting a project back may open another: that is the checkpoint's doing, and the chat goes with it.
      if (target) {
        reverting = true;
        try { host.restore(target); } finally { reverting = false; }
        // The page writes the open project before it loads it, so it reports no switch: look for one here.
        const now = host.read().activeId ?? NONE;
        if (now !== projectId) follow(now);
      }
      save();
      if (target) announce();
      return { reverted: target !== null, readerChanges };
    },
    newChat: () => { if (chat.busy) stopper.abort(); chat = open(); if (loading) discard = true; save(); },
    configure: (options) => {
      if (chat.busy) stopper.abort();
      how = { handover: options.handover ?? how.handover, promptLimit: options.promptLimit };
      showNotes = options.showNotes ?? showNotes;
      if (options.persist !== undefined && options.persist !== persistOn) {
        persistOn = options.persist;
        ({ store, locks, kept: keptAs } = choose());
        void enter(projectId);
        return;
      }
      chat = open();
      if (loading) discard = true;
      save();
    },
    withdraw: () => chat.withdraw(),
    failNext: (code, { retryAfterSeconds, resetsAt, after = 'start', message, requestId } = {}) => {
      changedSinceHook = false;
      failing = { after, error: { code, message: message ?? `A development hook failed this call with ${code}.`, retryable: RETRYABLE.has(code), ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }), ...(resetsAt === undefined ? {} : { resetsAt }), ...(requestId === undefined ? {} : { requestId }) } };
    },
    poseHosted: (on = true) => { posing = on; changed(); },
    delayNext: (ms) => { delay = Math.max(0, ms); },
    forceHandover: (when) => chat.close(when === 'before' ? 'now' : when === 'during' ? 'next_call' : 'after_change'),
    handovers,
    onHandover: (listener) => { handoverListeners.add(listener); return () => handoverListeners.delete(listener); },
    closedChats: () => chat.closed,
    checkpointDetails: detailsNow,
    onCheckpoint: (listener) => { checkpointListeners.add(listener); return () => checkpointListeners.delete(listener); },
    attachPanel: (hooks) => { panel = hooks; },
    ...(options.auth ? { auth: options.auth } : {}),
    badge: options.badge ?? null,
    ready: () => loaded.then(() => writes).then(() => undefined),
    onChange: (listener) => { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    state: () => ({ hosted: posing || options.badge === undefined, busy: chat.busy, full: chat.full, handover: how.handover === true, showNotes, project: projectId, readOnly, loading, kept, messages: chat.messages.length, chats: chat.chats, checkpoint: { open: !readOnly && checkpoint.open, readerChanges: !readOnly && checkpoint.userChanged, summary: readOnly ? null : checkpoint.summary() } }),
    events,
    on: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    confirmWith: (next) => { ask = next; },
    project: () => openProject(page).catch(() => null),
  };
  if (options.expose !== false) (window as unknown as { __circAgent?: DevAgent }).__circAgent = agent;
  // The count is the service's: it is asked for again as each message ends.
  if (options.auth) watchUsage(agent.on, options.auth);
  if (options.panel) mountPanel(options.panel, agent);
  void enter(projectId);
  return agent;
}
