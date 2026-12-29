// The agent loop: one reader message in, model calls and tool calls until the
// model is done or a limit stops it.
//
// The loop runs in the page and owns nothing but the conversation. The model
// is behind `deps.turn` (one call per round, `POST /v1/agent/turn`), the
// project is behind `deps.callTool` (the page's own agent tools), and what the
// reader must approve is behind `deps.confirm`. That keeps it testable without
// a browser, and lets the hosted backend replace the turn service unnoticed.
//
// Four things it does that the model does not have to:
//
//   - fills in the revision arguments every tool wants, from a status read
//     taken just before the call;
//   - compiles after every change to the project and puts the outcome in the
//     tool result, so the model always sees whether its edit built;
//   - asks the reader before a deletion or a new project;
//   - marks the checkpoint around every tool that writes to the workspace.
//
// The conversation is only ever appended to. A reply's blocks go back to the
// model exactly as it produced them.
import type { ToolDescriptor } from '../playground-contract.ts';
import type { CheckpointLog } from './checkpoint.ts';
import { WORKSPACE_WRITERS, confirmationFor, type Confirmation } from './confirm.ts';
import { isHostFilled } from './model-tools.ts';
import { touchedFiles } from './steps.ts';
import { trimForModel } from './trim.ts';
import {
  MAX_CONVERSATION_BYTES,
  MAX_CONVERSATION_MESSAGES,
  MAX_TOOL_CALLS_PER_MESSAGE,
  MAX_TOOL_RESULT_BLOCK_BYTES,
  MAX_TOOL_ROUNDS,
  MAX_USER_TEXT_BYTES,
  type ToolResultBlock,
  type ToolUseBlock,
  type TurnError,
  type TurnEvent,
  type TurnMessage,
  type TurnRequest,
  type TurnUsage,
  type UserMessage,
  PROMPT_TOKEN_LIMIT,
  promptTokens,
} from './turn-protocol.ts';
import { AGENT_API_VERSION } from '../playground-contract.ts';

export type ToolOutcome = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; retryable?: boolean } };

export interface LoopDeps {
  /** The page's `callTool`. */
  callTool(name: string, input: Record<string, unknown>): Promise<ToolOutcome>;
  /** One model call. Yields the events of the turn stream. */
  turn(request: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent>;
  /** The descriptors of the tools the model was given. A call to any other is refused here. */
  tools: readonly ToolDescriptor[];
  checkpoint: CheckpointLog;
  confirm(confirmation: Confirmation): Promise<boolean>;
  /** The open project, as the page sees it now. Without it no project counts as untouched. */
  project?(): Promise<OpenProject | null>;
  emit?(event: LoopEvent): void;
}

/** What the loop needs to know of the open project. */
export interface OpenProject {
  name: string;
  /** The project is as the page made it: the default name and the one starting file, with nothing changed. There is nothing of the reader's in it to protect. */
  untouched: boolean;
}

/** How one chat is run. All of it is optional: with none set a chat ends at
 *  its limit and the reader starts the next one. */
export interface LoopOptions {
  /** At the limit, ask for the note a new chat starts from, in place of a closing reply. */
  handover?: boolean;
  /** The prompt size that ends the chat, in tokens. The eval harness lowers it to force a hand-over. */
  promptLimit?: number;
  /** Text that opens the chat's first message, ahead of what the reader wrote. */
  seed?: string;
  /** A conversation to go on from: the one a stored chat had when the page was reloaded. */
  resume?: TurnMessage[];
  /** Called when the chat starts the call that writes its hand-over note. */
  onNote?: () => void;
}

export type EndReason = 'done' | 'stopped' | 'round_cap' | 'output_cap' | 'chat_full' | 'error';

export type LoopEvent =
  | { type: 'text'; text: string }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>; state: 'running' }
  /** `result` is a few words on what the call came to, for the step list. The loop does not write it: whoever relays the event may. */
  | { type: 'tool'; id: string; name: string; state: 'done' | 'failed' | 'declined' | 'here' | 'not_run'; code?: string; result?: string }
  | { type: 'check'; check: CompileCheck }
  | { type: 'round'; round: number; stopReason: string; usage: TurnUsage; costUsd: number | null; model: string }
  /** A call's prompt passed the token limit: this chat takes no more calls. */
  | { type: 'prompt_limit'; promptTokens: number; limit: number }
  | { type: 'end'; reason: EndReason; error?: TurnError };

/** What the loop tells the model about the project after a change. */
export interface CompileCheck {
  built: boolean;
  errors: number;
  warnings: number;
  diagnostics: { severity: string; code: string; message: string; file: string | null; line: number | null; column: number | null }[];
  /** Set when the check itself could not run. */
  unavailable?: string;
}

/** A change to the project sources or to how they compile. */
export const COMPILE_AFTER: ReadonlySet<string> = new Set(['circ_update_project', 'circ_create_project', 'circ_select_entry', 'circ_set_compile_settings']);
const WRITERS = new Set<string>(WORKSPACE_WRITERS);
const MAX_DIAGNOSTICS = 20;
const WAIT_MS = 15_000;

const encoder = new TextEncoder();
const bytes = (value: unknown): number => encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const at = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);

/** Where each precondition argument is read from in `circ_get_status`. */
const STATUS_PATH: Record<string, string[]> = {
  projectId: ['project', 'id'],
  expectedActiveProjectId: ['project', 'id'],
  expectedSourceRevision: ['currentTarget', 'sourceRevision'],
  expectedTargetEpoch: ['currentTarget', 'targetEpoch'],
  expectedRevision: ['projectVersion', 'revision'],
  expectedImageRevision: ['projectVersion', 'imageRevision'],
  expectedWorkspaceRevision: ['workspaceRevision'],
  expectedArtifactId: ['outputs', 'artifact', 'id'],
  expectedSessionId: ['simulation', 'id'],
  expectedLiveStateRevision: ['simulation', 'liveStateRevision'],
  expectedOptionsRevision: ['configuration', 'compile', 'revision'],
  expectedPreviewOptionsRevision: ['configuration', 'workbench', 'previewOptionsRevision'],
  expectedTruthOptionsRevision: ['configuration', 'workbench', 'truthOptionsRevision'],
  expectedWorkbenchSettingsRevision: ['configuration', 'workbench', 'revision'],
  expectedFacesRevision: ['configuration', 'workbench', 'faces', 'revision'],
  expectedPresentationRevision: ['configuration', 'presentationRevision'],
};
export const FILLED_ARGUMENTS = Object.keys(STATUS_PATH);

/** What to tell the model when the thing a precondition names does not exist yet. */
const MISSING: Record<string, string> = {
  expectedArtifactId: 'There is no compiled artifact. The project has to build without errors first.',
  expectedSessionId: 'There is no live simulation session. Call circ_prepare_simulation and wait for its operation.',
  expectedLiveStateRevision: 'There is no live simulation session. Call circ_prepare_simulation and wait for its operation.',
};

const failure = (code: string, message: string): ToolOutcome => ({ ok: false, error: { code, message } });

/** What the model is told when the reader says no. */
export const DECLINED = {
  delete_files: 'The reader said no to this. Do not try it again or reach the same result another way; carry on without it or ask what they would prefer.',
};

const named = (name: string) => (name ? `“${name.slice(0, 80)}”` : 'the open project');

/**
 * What the model is told when a new project is not made. Neither is a refusal:
 * the reader answered the question, or there was no question to ask. Both say
 * where the work goes and that it goes on now.
 */
export const USE_OPEN_PROJECT = {
  /** The reader was asked, and chose the open project. */
  chosen: (name: string) => `No project was created. The reader was asked and answered: use the open project ${named(name)}. That is their choice of where to build, and it approves changing that project's files for this request. Do the work there now with circ_update_project, in this same reply. Do not ask again where to build and do not create a project. The project holds the reader's own work: add the new circuit in new files where that serves the request, and replace an existing file only when the request needs it. If the new circuit should be what the reader sees run, make its file the entry with circ_select_entry. Say in your reply which files you added and which, if any, you replaced. The reader can revert everything you change.`,
  /** The open project is untouched, so the reader was not asked. */
  untouched: (name: string) => `No project was created, and the reader was not asked: the open project ${named(name)} is new and untouched. It holds only the page's starting file, which nobody has edited, so there is nothing of the reader's to protect. Build in it now with circ_update_project: replace the starting file and add the files you need. Do not ask where to build.`,
};

/** The first words of a note the page puts ahead of a reader's message. The prompt names this tag. */
export const PAGE_NOTE = '<page-note>';

/** The fact about an untouched project, ahead of the reader's message: a build request is built in place. */
export const untouchedNote = (name: string) => `${PAGE_NOTE}The open project ${named(name)} is new and untouched: it holds only the page's starting file, which nobody has edited. If the message below asks you to build something, build it in this project, replacing the starting file. Do not create a project and do not ask where to build.</page-note>`;

export class AgentChat {
  /** The conversation, exactly as the turn service will be sent it. */
  readonly messages: TurnMessage[] = [];
  private running = false;
  /** Set once a call's prompt passes the token limit, as the model counted it. */
  private overPrompt = false;
  private readonly byName: Map<string, ToolDescriptor>;
  /** The source revision each file's first chunk was read at, by file name. */
  private readonly readBegan = new Map<string, string>();
  /** The note for the chat that follows this one, once asked for. Null when it could not be written. */
  note: string | null = null;
  private noteAsked = false;
  private limit: number;
  private closeAfterChange = false;

  constructor(private readonly deps: LoopDeps, private readonly options: LoopOptions = {}) {
    this.byName = new Map(deps.tools.map((tool) => [tool.name, tool]));
    this.limit = options.promptLimit ?? PROMPT_TOKEN_LIMIT;
    if (options.resume) this.messages.push(...structuredClone(options.resume));
  }

  get busy(): boolean { return this.running; }

  /** True when the next message has to start a new chat. What decides is the
   *  model's own count of the prompt. The byte limit is only the service's
   *  backstop, so no margin is kept under it: a chat is refused here for its
   *  size only once the service would refuse it too. */
  get full(): boolean {
    return this.overPrompt || this.messages.length > MAX_CONVERSATION_MESSAGES - 2 * MAX_TOOL_ROUNDS - 1 || bytes(this.request()) > MAX_CONVERSATION_BYTES;
  }

  private request(closing = false): TurnRequest { return closing ? { apiVersion: AGENT_API_VERSION, messages: this.messages, closing: true } : { apiVersion: AGENT_API_VERSION, messages: this.messages }; }
  private emit(event: LoopEvent): void { this.deps.emit?.(event); }
  private end(reason: EndReason, error?: TurnError): EndReason { this.emit(error ? { type: 'end', reason, error } : { type: 'end', reason }); return reason; }

  /** Send a reader message and run until the model is done or something stops it. */
  /** `carried` marks a request an earlier chat ran out of room for: the reader
   *  sent it once, so it does not open a second checkpoint. */
  /** `note` is a fact from the page about the open project, put ahead of the text. */
  async send(text: string, signal: AbortSignal, how: { carried?: boolean; note?: string | null } = {}): Promise<EndReason> {
    if (this.running) throw new Error('A message is already running.');
    const trimmed = text.trim();
    if (trimmed.length === 0) throw new Error('A message needs text.');
    if (bytes(trimmed) > MAX_USER_TEXT_BYTES) throw new Error(`A message may be at most ${MAX_USER_TEXT_BYTES} bytes.`);
    if (this.full) return this.end('chat_full');
    // A turn that was stopped or failed leaves the last word with the user
    // (a message never answered, or results a stopped round owed). The new
    // text joins that message: two user messages in a row are not a conversation.
    const last = this.messages.at(-1);
    const note = how.note ? [{ type: 'text' as const, text: how.note }] : [];
    if (last?.role === 'user') last.content.push(...note, { type: 'text', text: trimmed });
    else this.messages.push({ role: 'user', content: [...(this.messages.length === 0 && this.options.seed ? [{ type: 'text' as const, text: this.options.seed }] : []), ...note, { type: 'text', text: trimmed }] });
    if (!how.carried) this.deps.checkpoint.beginTurn();
    return this.run(signal);
  }

  /** Take back the reader's last message, if the model never answered it:
   *  a turn that was blocked before it began leaves the text with the reader,
   *  to send again later, and the conversation as it was. False when there is
   *  nothing to take back. */
  withdraw(): boolean {
    if (this.running) return false;
    const last = this.messages.at(-1);
    if (last?.role !== 'user' || last.content.at(-1)?.type !== 'text') return false;
    last.content.pop();
    // The page's note came with the message and goes with it.
    const before = last.content.at(-1);
    if (before?.type === 'text' && before.text.startsWith(PAGE_NOTE)) last.content.pop();
    // What is left is nothing, or only the note a new chat opens with: the next message brings that again.
    const onlySeed = this.messages.length === 1 && last.content.length === 1 && last.content[0].type === 'text' && last.content[0].text === this.options.seed;
    if (last.content.length === 0 || onlySeed) this.messages.pop();
    return true;
  }

  /** End the chat where it stands, as if it had reached its limit: now, on
   *  the next model call whatever its size, or on the first model call after
   *  a tool has changed the project (a request closed on when partly done). The eval harness uses it to put a
   *  hand-over at a chosen message. */
  close(when: 'now' | 'next_call' | 'after_change'): void {
    if (when === 'now') this.overPrompt = true;
    else if (when === 'next_call') this.limit = -1;
    else this.closeAfterChange = true;
  }

  /** Ask, once, for the note the next chat starts from. The exchange is not
   *  added to the conversation: the chat is over. A call that fails or is
   *  stopped leaves the note null, and the next chat starts without one. */
  async writeNote(signal: AbortSignal): Promise<string | null> {
    if (this.noteAsked) return this.note;
    this.noteAsked = true;
    if (this.messages.length === 0 || signal.aborted) return null;
    // Said before the call: it can take a while, and the reader is waiting on it.
    this.options.onNote?.();
    let text = '';
    try {
      for await (const event of this.deps.turn({ apiVersion: AGENT_API_VERSION, messages: this.messages, handover: true }, signal)) {
        if (event.event !== 'message') continue;
        this.emit({ type: 'round', round: 0, stopReason: event.data.stopReason, usage: event.data.usage, costUsd: event.data.costUsd, model: event.data.model });
        // A note cut off at the output limit is no record to start from.
        if (event.data.stopReason === 'end_turn') text = event.data.message.content.filter((block) => block.type === 'text').map((block) => String(block.text ?? '')).join('\n').trim();
      }
    } catch { /* stopped, or the service could not be reached: no note */ }
    this.note = text.length > 0 && !signal.aborted ? text : null;
    return this.note;
  }

  /** Run again from where a failed turn left off, without a new message. */
  async retry(signal: AbortSignal): Promise<EndReason> {
    if (this.running) throw new Error('A message is already running.');
    if (this.messages.at(-1)?.role !== 'user') throw new Error('There is nothing to retry.');
    return this.run(signal);
  }

  private async run(signal: AbortSignal): Promise<EndReason> {
    this.running = true;
    try {
      // Rounds already taken for this reader message: a retry, or a message
      // that follows a stopped turn, continues the count the service keeps.
      let taken = 0;
      for (let index = this.messages.length - 1; index >= 0; index -= 1) {
        const message = this.messages[index];
        if (message.role === 'assistant') taken += 1;
        else if (message.content.some((block) => block.type === 'text')) break;
      }
      /** The next call is the last of a chat that reached its token limit: an answer, no tools. */
      let closing = false;
      for (let round = taken + 1; ; round += 1) {
        if (signal.aborted) return this.end('stopped');
        let reply: Extract<TurnEvent, { event: 'message' }>['data'] | null = null;
        let error: TurnError | null = null;
        try {
          for await (const event of this.deps.turn(this.request(closing), signal)) {
            if (event.event === 'text') this.emit({ type: 'text', text: event.data.text });
            else if (event.event === 'message') reply = event.data;
            else error = event.data;
          }
        } catch (thrown) {
          if (signal.aborted) return this.end('stopped');
          error = { code: 'UPSTREAM_UNAVAILABLE', message: thrown instanceof Error ? thrown.message : 'The agent service could not be reached.', retryable: true };
        }
        if (signal.aborted) return this.end('stopped');
        if (error) return this.end(error.code === 'CONVERSATION_TOO_LONG' ? 'chat_full' : error.code === 'TOOL_ROUND_CAP' ? 'round_cap' : 'error', error);
        if (!reply) return this.end('error', { code: 'STREAM_DROPPED', message: 'The agent service closed the stream without a reply.', retryable: true });

        this.emit({ type: 'round', round, stopReason: reply.stopReason, usage: reply.usage, costUsd: reply.costUsd, model: reply.model });
        const content = reply.message.content;
        // A reply the model was made to discard, or an empty one, is not part of the conversation.
        if (reply.stopReason === 'schema_enforcement_failed') return this.end('error', { code: 'INTERNAL_ERROR', message: 'The model produced a reply that did not fit its tools. Try again.', retryable: true });
        if (!Array.isArray(content) || content.length === 0) return this.end('done');
        this.messages.push({ role: 'assistant', content });

        const calls = content.filter((block): block is ToolUseBlock => block.type === 'tool_use');
        // The model's own count of the prompt decides when a chat has grown
        // too long: bytes only estimate it. The reader is told once, and the
        // chat takes no message after this one.
        const over = promptTokens(reply.usage) > this.limit;
        if (over && !this.overPrompt) {
          this.overPrompt = true;
          this.emit({ type: 'prompt_limit', promptTokens: promptTokens(reply.usage), limit: this.limit });
        }
        // The closing call of a chat that reached its limit: whatever came back ends it.
        if (closing) {
          if (calls.length) this.messages.push({ role: 'user', content: calls.map((call) => toResultBlock(call.id, failure('CHAT_FULL', 'This chat reached its length limit, so the call did not run.'))) } as UserMessage);
          return this.end('chat_full');
        }
        // The closing call: the tool rounds are spent and the service asked
        // for an answer only. Whatever came back ends the message as capped.
        if (round > MAX_TOOL_ROUNDS) {
          if (calls.length) this.messages.push({ role: 'user', content: calls.map((call) => toResultBlock(call.id, failure('TOOL_ROUND_LIMIT', `This message has used its ${MAX_TOOL_ROUNDS} tool rounds, so the call did not run.`))) } as UserMessage);
          return this.end('round_cap');
        }
        if (calls.length === 0) {
          if (reply.stopReason === 'model_context_window_exceeded') return this.end('chat_full');
          // The answer that crossed the limit stands. The note for the next
          // chat is written now, while the conversation is still cached.
          if (this.options.handover && this.overPrompt) await this.writeNote(signal);
          return this.end(reply.stopReason === 'max_tokens' ? 'output_cap' : 'done');
        }

        // The reply that crossed the token limit asked for tools. They do not
        // run: reading their results would take a larger call still. One call
        // with tools off follows, as at the round cap, so the reader is told
        // where things stand. On the last tool round the cap's own closing
        // call does that.
        if (over && round < MAX_TOOL_ROUNDS) {
          for (const call of calls) this.emit({ type: 'tool', id: call.id, name: call.name, state: 'not_run', code: 'CHAT_FULL' });
          // With a hand-over the closing call writes the note instead, and
          // the request is carried into the new chat.
          if (this.options.handover) {
            this.messages.push({ role: 'user', content: calls.map((call) => toResultBlock(call.id, failure('CHAT_FULL', 'This chat reached its length limit, so the call did not run. No tool can run in this chat again. The request continues in a new chat.'))) } as UserMessage);
            await this.writeNote(signal);
            return this.end(signal.aborted ? 'stopped' : 'chat_full');
          }
          this.messages.push({ role: 'user', content: calls.map((call) => toResultBlock(call.id, failure('CHAT_FULL', 'This chat reached its length limit, so the call did not run. No tool can run in this chat again. Tell the reader where things stand: what is done, what is not, and what you did not check. They can continue in a new chat.'))) } as UserMessage);
          closing = true;
          continue;
        }
        // Every call is owed a result, whether it runs or not.
        const lastRound = round >= MAX_TOOL_ROUNDS;
        const results: ToolResultBlock[] = [];
        let stopped = false;
        for (const [index, call] of calls.entries()) {
          let outcome: ToolOutcome;
          let state: 'done' | 'failed' | 'declined' | 'here' | 'not_run';
          if (signal.aborted) { stopped = true; outcome = failure('STOPPED', 'The reader stopped this turn before the call ran.'); state = 'not_run'; }
          else if (reply.stopReason !== 'tool_use') { outcome = failure('REPLY_CUT_OFF', 'The reply ended before its tool calls were complete, so none of them ran. Make the call again, smaller.'); state = 'not_run'; }
          else if (lastRound) { outcome = failure('TOOL_ROUND_LIMIT', `This message has used its ${MAX_TOOL_ROUNDS} tool rounds, so the call did not run. No tool can run until the reader writes again. Tell them where things stand: what is done, what is not, and what you did not check.`); state = 'not_run'; }
          else if (index >= MAX_TOOL_CALLS_PER_MESSAGE) { outcome = failure('TOO_MANY_CALLS', `At most ${MAX_TOOL_CALLS_PER_MESSAGE} tool calls run from one reply.`); state = 'not_run'; }
          else {
            this.emit({ type: 'tool', id: call.id, name: call.name, input: call.input, state: 'running' });
            const ran = await this.runTool(call);
            outcome = ran.outcome;
            state = ran.declined ? 'declined' : ran.here ? 'here' : outcome.ok ? 'done' : 'failed';
          }
          this.emit({ type: 'tool', id: call.id, name: call.name, state, ...(outcome.ok ? {} : { code: outcome.error.code }) });
          const notice = !lastRound && round === MAX_TOOL_ROUNDS - 1 && index === calls.length - 1 ? 'One tool round is left for this message. Use it only if you must, then tell the reader where things stand.' : undefined;
          results.push(toResultBlock(call.id, outcome, notice));
        }
        this.messages.push({ role: 'user', content: results } as UserMessage);
        if (stopped || signal.aborted) return this.end('stopped');
        // One more call follows the last round, for the closing reply.
      }
    } finally {
      this.running = false;
    }
  }

  private async runTool(call: ToolUseBlock): Promise<{ outcome: ToolOutcome; declined?: boolean; here?: boolean }> {
    const descriptor = this.byName.get(call.name);
    if (!descriptor) return { outcome: failure('UNKNOWN_TOOL', `${call.name.slice(0, 64)} is not a tool you have.`) };
    // Whatever the model put in a precondition argument is dropped: they are not its to set.
    const input: Record<string, unknown> = Object.fromEntries(Object.entries(isRecord(call.input) ? call.input : {}).filter(([name]) => !isHostFilled(name)));

    const confirmation = confirmationFor(call.name, input);
    if (confirmation?.kind === 'create_project') {
      // Neither way of not making a project is a refusal, so neither is an error: the result says where the work goes.
      const open = await this.openProject();
      const stay = (note: string): { outcome: ToolOutcome; here: true } => ({ here: true, outcome: { ok: true, data: { created: false, ...(open ? { openProject: open.name } : {}), note } } });
      // Nothing of the reader's is in an untouched project: the work goes there and nobody is asked.
      if (open?.untouched) return stay(USE_OPEN_PROJECT.untouched(open.name));
      // The reader's other answer is to use the open project.
      if (!(await this.deps.confirm(confirmation))) return stay(USE_OPEN_PROJECT.chosen(open?.name ?? ''));
    } else if (confirmation && !(await this.deps.confirm(confirmation))) {
      return { declined: true, outcome: failure('DECLINED_BY_READER', DECLINED.delete_files) };
    }

    const writes = WRITERS.has(call.name);
    if (writes) this.deps.checkpoint.beforeTool();
    /** The files this call renamed, for the checkpoint: it sees only texts and cannot tell a rename by itself. */
    let renamed: { from: string; to: string }[] = [];
    try {
      const filled = await this.fill(descriptor, input);
      if (!filled.ok) return { outcome: filled };
      const read = call.name === 'circ_read_file' ? await this.continueRead(filled.data as Record<string, unknown>) : null;
      if (read && !read.ok) return { outcome: read };
      let outcome: ToolOutcome;
      try { outcome = strip(await this.deps.callTool(call.name, (read?.data ?? filled.data) as Record<string, unknown>)); } catch (thrown) { outcome = failure('TOOL_FAILED', thrown instanceof Error ? thrown.message : 'The tool failed.'); }
      if (read) this.noteRead(read.data as Record<string, unknown>, outcome);
      if (outcome.ok && call.name === 'circ_update_project') renamed = touchedFiles(input).flatMap((file) => (file.after !== null && file.after !== file.before ? [{ from: file.before, to: file.after }] : []));
      outcome = trimForModel(call.name, outcome);
      if (outcome.ok && writes && this.closeAfterChange) this.limit = -1;
      if (outcome.ok && COMPILE_AFTER.has(call.name)) {
        const check = await this.compileCheck();
        this.emit({ type: 'check', check });
        outcome = { ok: true, data: { result: outcome.data, check } };
      }
      return { outcome };
    } finally {
      if (writes) this.deps.checkpoint.afterTool(renamed);
    }
  }

  /** The open project, or null when the page cannot say. */
  private async openProject(): Promise<OpenProject | null> {
    try { return (await this.deps.project?.()) ?? null; } catch { return null; }
  }

  /** The model's arguments plus the preconditions the tool requires, read from status now. */
  private async fill(descriptor: ToolDescriptor, input: Record<string, unknown>): Promise<ToolOutcome> {
    const wanted = descriptor.inputSchema.required.filter(isHostFilled);
    if (wanted.length === 0) return { ok: true, data: input };
    const status = await this.status();
    if (!status.ok) return status;
    const filled: Record<string, unknown> = { ...input };
    for (const name of wanted) {
      const path = STATUS_PATH[name];
      const value = path ? at(status.data, ...path) : undefined;
      if (typeof value === 'string' && value.length > 0) { filled[name] = value; continue; }
      // A precondition the tool accepts as null states that the thing is absent.
      if (acceptsNull(descriptor.inputSchema.properties[name])) { filled[name] = null; continue; }
      return failure('PRECONDITION_UNAVAILABLE', MISSING[name] ?? `The page has no ${name} to supply yet.`);
    }
    return { ok: true, data: filled };
  }

  /** circ_read_file wants the revision of the first chunk on every later one, so
   *  that a file that changes between chunks is caught. The model cannot name it,
   *  so the loop does: the revision the file's first chunk came back with. A read
   *  that starts at an offset has no first chunk, and names the revision now. */
  private async continueRead(input: Record<string, unknown>): Promise<ToolOutcome> {
    if (typeof input.offset !== 'number' || !(input.offset > 0)) return { ok: true, data: input };
    let began = this.readBegan.get(String(input.name));
    if (began === undefined) {
      const status = await this.status();
      if (!status.ok) return status;
      const now = at(status.data, ...STATUS_PATH.expectedSourceRevision);
      if (typeof now !== 'string' || now.length === 0) return failure('PRECONDITION_UNAVAILABLE', 'The page has no source revision to supply yet.');
      began = now;
    }
    return { ok: true, data: { ...input, expectedSourceRevision: began } };
  }

  /** Remember where a read began. Only a first chunk sets it: after the tool
   *  says the source moved, the stale revision stays, so a retry from the same
   *  offset is refused again until the file is read from offset 0. */
  private noteRead(input: Record<string, unknown>, outcome: ToolOutcome): void {
    const revision = outcome.ok ? at(outcome.data, 'sourceRevision') : undefined;
    if (outcome.ok && !(typeof input.offset === 'number' && input.offset > 0) && typeof revision === 'string') this.readBegan.set(String(input.name), revision);
  }

  private async status(): Promise<ToolOutcome> {
    try { return strip(await this.deps.callTool('circ_get_status', {})); } catch (thrown) { return failure('TOOL_FAILED', thrown instanceof Error ? thrown.message : 'Status could not be read.'); }
  }

  /** Compile what is there now, wait for it, and read the diagnostics. */
  private async compileCheck(): Promise<CompileCheck> {
    const unavailable = (why: string): CompileCheck => ({ built: false, errors: 0, warnings: 0, diagnostics: [], unavailable: why });
    const compile = this.byName.get('circ_compile');
    if (!compile) return unavailable('This agent has no compile tool.');
    let ticket: ToolOutcome = failure('NOT_RUN', '');
    // The reader may be typing: a compile refused for a revision that just moved is asked once more.
    for (let attempt = 0; attempt < 2 && !ticket.ok; attempt += 1) {
      const filled = await this.fill(compile, {});
      if (!filled.ok) return unavailable(filled.error.message);
      ticket = strip(await this.deps.callTool('circ_compile', filled.data as Record<string, unknown>));
    }
    if (!ticket.ok) return unavailable(ticket.error.message);
    const analysisId = at(ticket.data, 'analysis', 'operationId');
    const compileId = at(ticket.data, 'compile', 'operationId');
    if (typeof analysisId !== 'string' || typeof compileId !== 'string') return unavailable('The compile did not start.');
    const analysed = strip(await this.deps.callTool('circ_wait_for_operation', { operationId: analysisId, timeoutMs: WAIT_MS }));
    const compiled = strip(await this.deps.callTool('circ_wait_for_operation', { operationId: compileId, timeoutMs: WAIT_MS }));
    if (!compiled.ok) return unavailable(compiled.error.message);
    if (at(compiled.data, 'wait') !== 'terminal') return unavailable('The compile did not finish in time. Call circ_wait_for_operation on it.');
    const state = at(compiled.data, 'operation', 'state');
    // The diagnostics of a compile are the ones its analysis produced.
    const read = strip(await this.deps.callTool('circ_get_diagnostics', { operationId: analysisId, limit: MAX_DIAGNOSTICS }));
    const list = read.ok && Array.isArray(at(read.data, 'diagnostics')) ? (at(read.data, 'diagnostics') as unknown[]) : [];
    const counts = (read.ok ? at(read.data, 'counts') : null) ?? (analysed.ok ? at(analysed.data, 'operation', 'counts') : null) ?? at(compiled.data, 'operation', 'counts');
    const check: CompileCheck = {
      built: state === 'succeeded',
      errors: Number(at(counts, 'errors') ?? 0),
      warnings: Number(at(counts, 'warnings') ?? 0),
      diagnostics: list.slice(0, MAX_DIAGNOSTICS).map((item) => ({
        severity: String(at(item, 'severity') ?? ''),
        code: String(at(item, 'code') ?? ''),
        message: String(at(item, 'message') ?? '').slice(0, 400),
        file: typeof at(item, 'location', 'fileName') === 'string' ? (at(item, 'location', 'fileName') as string) : null,
        line: typeof at(item, 'location', 'sourceRange', 'startLine') === 'number' ? (at(item, 'location', 'sourceRange', 'startLine') as number) : null,
        column: typeof at(item, 'location', 'sourceRange', 'startColumn') === 'number' ? (at(item, 'location', 'sourceRange', 'startColumn') as number) : null,
      })),
    };
    if (!check.built && check.errors === 0) check.unavailable = `The compile ended as "${String(state)}" without diagnostics.`;
    return check;
  }
}

function acceptsNull(schema: unknown): boolean {
  return isRecord(schema) && Array.isArray(schema.anyOf) && schema.anyOf.some((option) => isRecord(option) && option.type === 'null');
}

/** The page wraps every result in its own envelope (`apiVersion`, `pageId`); the model needs neither. */
function strip(outcome: ToolOutcome): ToolOutcome {
  if (outcome.ok) return { ok: true, data: outcome.data };
  return { ok: false, error: { code: String(outcome.error?.code ?? 'TOOL_FAILED'), message: String(outcome.error?.message ?? 'The tool failed.') } };
}

function toResultBlock(id: string, outcome: ToolOutcome, notice?: string): ToolResultBlock {
  let content = JSON.stringify(notice ? { ...outcome, notice } : outcome);
  if (bytes(content) > MAX_TOOL_RESULT_BLOCK_BYTES) {
    content = JSON.stringify({ ok: false, error: { code: 'RESULT_TOO_LARGE', message: 'The result was too large to return. Ask for less: a smaller page, a narrower range, or one file.' }, ...(notice ? { notice } : {}) });
    return { type: 'tool_result', tool_use_id: id, content, is_error: true };
  }
  return outcome.ok ? { type: 'tool_result', tool_use_id: id, content } : { type: 'tool_result', tool_use_id: id, content, is_error: true };
}
