// The embedded agent in a development page, without a panel: one object on
// `window` that the eval harness and the page-level checks drive, and that the
// panel will sit on. Loaded by a dynamic import that only a dev server with
// `CIRC_AGENT_URL` set reaches; no production build contains this module.
import { toolDescriptors } from '../agent-tools/catalogue.ts';
import type { PlaygroundPageApi } from '../playground-contract.ts';
import { CheckpointLog, type CheckpointSummary, type Checkpointed } from './checkpoint.ts';
import type { Confirmation } from './confirm.ts';
import { AgentChat, type EndReason, type LoopEvent, type ToolOutcome } from './loop.ts';
import { pinnedDescriptors } from './model-tools.ts';
import { mountPanel } from './panel.ts';
import { fetchTurn } from './transport.ts';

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
  state(): { busy: boolean; full: boolean; messages: number; checkpoint: { open: boolean; readerChanges: boolean; summary: CheckpointSummary | null } };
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
  const deps = {
    callTool: (name: string, input: Record<string, unknown>) => page.callTool(name, input) as Promise<ToolOutcome>,
    turn: fetchTurn(options.url.replace(/\/+$/, '')),
    tools: pinnedDescriptors(toolDescriptors),
    checkpoint,
    confirm: (confirmation: Confirmation) => ask(confirmation),
    emit: (event: LoopEvent) => { events.push(event); for (const listener of listeners) listener(event); },
  };
  let chat = new AgentChat(deps);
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
    newChat: () => { if (chat.busy) stopper.abort(); chat = new AgentChat(deps); },
    state: () => ({ busy: chat.busy, full: chat.full, messages: chat.messages.length, checkpoint: { open: checkpoint.open, readerChanges: checkpoint.userChanged, summary: checkpoint.summary() } }),
    events,
    on: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    confirmWith: (next) => { ask = next; },
  };
  (window as unknown as { __circAgent?: DevAgent }).__circAgent = agent;
  if (options.panel) mountPanel(options.panel, agent);
  return agent;
}
