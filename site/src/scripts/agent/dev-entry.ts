// The embedded agent in a development page, without a panel: one object on
// `window` that the eval harness and the page-level checks drive, and that the
// panel will sit on. Loaded by a dynamic import that only a dev server with
// `CIRC_AGENT_URL` set reaches; no production build contains this module.
import { toolDescriptors } from '../agent-tools/catalogue.ts';
import type { PlaygroundPageApi } from '../playground-contract.ts';
import { CheckpointLog, type CheckpointSummary, type Checkpointed } from './checkpoint.ts';
import type { Confirmation } from './confirm.ts';
import type { EndReason, LoopEvent, ToolOutcome } from './loop.ts';
import { AgentSession, type Handover } from './session.ts';
import { pinnedDescriptors } from './model-tools.ts';
import { mountPanel } from './panel.ts';
import { fetchTurn } from './transport.ts';
import type { TurnError, TurnErrorCode, TurnEvent, TurnRequest } from './turn-protocol.ts';

export type HandoverEvent = { phase: 'writing' } | ({ phase: 'done' } & Handover);

export interface AgentHost { read(): Checkpointed; restore(checkpoint: Checkpointed): void }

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
   *  note, folded, under its divider. It is off by default. */
  configure(options: { handover?: boolean; promptLimit?: number; showNotes?: boolean }): void;
  /** Take back the last message if the model never answered it, so a blocked
   *  message can be sent again later. False when there was nothing to take back. */
  withdraw(): boolean;
  /** Development only: make the next call to the turn service fail with this
   *  code, at once or after some text has streamed, without reaching the
   *  service. It is how each blocked and connection state is shown on demand. */
  failNext(code: TurnErrorCode, options?: { retryAfterSeconds?: number; resetsAt?: string; after?: 'start' | 'text'; message?: string }): void;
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
  state(): { busy: boolean; full: boolean; handover: boolean; showNotes: boolean; messages: number; chats: number; checkpoint: { open: boolean; readerChanges: boolean; summary: CheckpointSummary | null } };
  /** Every loop event since the page loaded, oldest first. */
  readonly events: LoopEvent[];
  on(listener: (event: LoopEvent) => void): () => void;
  /** Replace how the reader is asked. The default is the browser's own dialog. */
  confirmWith(ask: (confirmation: Confirmation) => Promise<boolean>): void;
}

const describe = (confirmation: Confirmation): string => confirmation.kind === 'delete_files'
  ? `The agent wants to delete ${confirmation.files.join(', ')}. Allow it?`
  : `The agent wants to create a new project "${confirmation.name}"${confirmation.files.length ? ` with ${confirmation.files.join(', ')}` : ''}. Allow it?`;

export function installAgent(options: { url: string; host: AgentHost; page: PlaygroundPageApi; panel?: HTMLElement | null }): DevAgent {
  const { host, page } = options;
  const checkpoint = new CheckpointLog(host.read);
  const events: LoopEvent[] = [];
  const listeners = new Set<(event: LoopEvent) => void>();
  let ask = async (confirmation: Confirmation): Promise<boolean> => window.confirm(describe(confirmation));
  let stopper = new AbortController();
  // The two development hooks sit in front of the transport: one call fails or waits, then it is itself again.
  const real = fetchTurn(options.url.replace(/\/+$/, ''));
  let failing: { error: TurnError; after: 'start' | 'text' } | null = null;
  let delay = 0;
  const RETRYABLE = new Set<TurnErrorCode>(['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE', 'STREAM_DROPPED', 'INTERNAL_ERROR']);
  const turn = async function* (request: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
    const wait = delay;
    delay = 0;
    if (wait > 0) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    if (signal.aborted) return;
    const fail = failing;
    failing = null;
    if (!fail) { yield* real(request, signal); return; }
    if (fail.after === 'text') yield { event: 'text', data: { text: 'Reading the project. ' } };
    yield { event: 'error', data: fail.error };
  };
  const deps = {
    callTool: (name: string, input: Record<string, unknown>) => page.callTool(name, input) as Promise<ToolOutcome>,
    turn,
    tools: pinnedDescriptors(toolDescriptors),
    checkpoint,
    confirm: (confirmation: Confirmation) => ask(confirmation),
    emit: (event: LoopEvent) => { events.push(event); for (const listener of listeners) listener(event); },
  };
  const handovers: Handover[] = [];
  const handoverListeners = new Set<(event: HandoverEvent) => void>();
  const tell = (event: HandoverEvent) => { for (const listener of handoverListeners) listener(event); };
  // A reader in the panel is never left at a full chat: the next one opens from its notes.
  let how: { handover?: boolean; promptLimit?: number } = { handover: !!options.panel };
  let showNotes = false;
  const open = () => new AgentSession(deps, how, (handover) => { handovers.push(handover); tell({ phase: 'done', ...handover }); }, () => tell({ phase: 'writing' }));
  let chat = open();
  const fresh = () => { stopper = new AbortController(); return stopper.signal; };

  const agent: DevAgent = {
    send: (text) => chat.send(text, fresh()),
    retry: () => chat.retry(fresh()),
    stop: () => stopper.abort(),
    keep: () => checkpoint.keep(),
    revert: ({ discardReaderChanges = false } = {}) => {
      if (chat.busy) return { reverted: false, readerChanges: checkpoint.userChanged };
      const readerChanges = checkpoint.userChanged;
      if (readerChanges && !discardReaderChanges) return { reverted: false, readerChanges };
      const target = checkpoint.revert();
      if (target) host.restore(target);
      return { reverted: target !== null, readerChanges };
    },
    newChat: () => { if (chat.busy) stopper.abort(); chat = open(); },
    configure: (options) => {
      if (chat.busy) stopper.abort();
      how = { handover: options.handover ?? how.handover, promptLimit: options.promptLimit };
      showNotes = options.showNotes ?? showNotes;
      chat = open();
    },
    withdraw: () => chat.withdraw(),
    failNext: (code, { retryAfterSeconds, resetsAt, after = 'start', message } = {}) => {
      failing = { after, error: { code, message: message ?? `A development hook failed this call with ${code}.`, retryable: RETRYABLE.has(code), ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }), ...(resetsAt === undefined ? {} : { resetsAt }) } };
    },
    delayNext: (ms) => { delay = Math.max(0, ms); },
    forceHandover: (when) => chat.close(when === 'before' ? 'now' : when === 'during' ? 'next_call' : 'after_change'),
    handovers,
    onHandover: (listener) => { handoverListeners.add(listener); return () => handoverListeners.delete(listener); },
    closedChats: () => chat.closed,
    state: () => ({ busy: chat.busy, full: chat.full, handover: how.handover === true, showNotes, messages: chat.messages.length, chats: chat.chats, checkpoint: { open: checkpoint.open, readerChanges: checkpoint.userChanged, summary: checkpoint.summary() } }),
    events,
    on: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    confirmWith: (next) => { ask = next; },
  };
  (window as unknown as { __circAgent?: DevAgent }).__circAgent = agent;
  if (options.panel) mountPanel(options.panel, agent);
  return agent;
}
