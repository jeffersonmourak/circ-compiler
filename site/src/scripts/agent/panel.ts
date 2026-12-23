// The chat panel of the embedded agent prototype, at the smallest size that
// lets the agent be judged: a transcript, a composer with Send and Stop, the
// checkpoint with Keep and Revert, and the two questions the agent must ask.
//
// It is built in script and carries its own styles, so nothing of it is in
// the page markup or the site stylesheet, and no production build holds it.
// It reads the playground's own tokens (`--fg`, `--muted`, `--accent`,
// `--border`) and button classes, so it follows the theme.
import type { CheckpointSummary } from './checkpoint.ts';
import type { Confirmation } from './confirm.ts';
import type { TranscriptNode } from './chat-store.ts';
import type { DevAgent, HandoverEvent, PanelView } from './dev-entry.ts';
import { COMPILE_AFTER, type EndReason, type LoopEvent } from './loop.ts';
import { describeCheck, describeWork } from './steps.ts';
import { COLD_START, describeError, describeRoundCap, describeStopped, isBlock, retryWait, sendAgainIn, type PanelState, type Standing } from './states.ts';

const STYLE = `
.pg-chat { display: flex; flex-direction: column; gap: 10px; }
.pg-chat-log { display: flex; flex-direction: column; gap: 8px; max-height: 46vh; overflow-y: auto; }
.pg-chat-log:empty::before { content: 'Ask for a circuit, a fix or an explanation. Changes appear in the editor as they are made.'; color: var(--muted); }
.pg-chat-msg { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.pg-chat-msg[data-from='reader'] { align-self: flex-end; max-width: 92%; padding: 6px 9px; border: 1px solid var(--border); border-radius: 8px; }
.pg-chat-step { margin: 0; color: var(--muted); font: 11px var(--font-mono); overflow-wrap: anywhere; }
.pg-chat-step[data-result]::after { content: attr(data-result); float: right; padding-left: 10px; }
.pg-chat-work { margin: 0; color: var(--fg); font: 600 11px var(--font-mono); }
.pg-chat-card strong { font-weight: 600; }
.pg-chat-wait { margin: 0; color: var(--muted); font: 11px var(--font-mono); }
.pg-chat-step[data-state='failed'], .pg-chat-step[data-state='declined'], .pg-chat-note[data-kind='error'] { color: var(--error, #c0392b); }
.pg-chat-note { margin: 0; padding: 6px 9px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); }
.pg-chat-divider { display: flex; align-items: center; gap: 8px; margin: 4px 0; color: var(--muted); font: 11px var(--font-mono); }
.pg-chat-divider::before, .pg-chat-divider::after { content: ''; flex: 1; border-top: 1px solid var(--border); }
.pg-chat-state { display: flex; flex-direction: column; gap: 4px; }
.pg-chat-state strong { color: var(--fg); font-weight: 600; }
.pg-chat-state[data-kind='error'] strong { color: var(--error, #c0392b); }
.pg-chat-state span { color: var(--muted); }
.pg-chat-msg[data-state='unsent'] { opacity: 0.55; }
.pg-chat-handnote { color: var(--muted); font: 11px var(--font-mono); }
.pg-chat-handnote pre { margin: 6px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.pg-chat-card { display: flex; flex-direction: column; gap: 8px; padding: 9px; border: 1px solid var(--accent); border-radius: 8px; }
.pg-chat-card p { margin: 0; }
.pg-chat-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pg-chat-input { width: 100%; min-height: 58px; resize: vertical; box-sizing: border-box; padding: 7px 9px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--fg); font: inherit; }
.pg-chat-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.pg-chat-meta { margin: 0; color: var(--muted); font: 11px var(--font-mono); }
.pg-chat [hidden] { display: none; }
`;

const END_NOTE: Partial<Record<EndReason, string>> = {
  output_cap: 'The reply was cut off at the output limit.',
  chat_full: 'This chat is full. Start a new chat to continue; the project keeps its changes.',
};

/** What the panel says about where a chat is kept and who holds it. */
export const KEEPING_TEXT = {
  otherTab: "This project's chat is open in another tab. Use it there, or close that tab to continue here.",
  memory: 'This chat could not be stored. It will not survive a reload.',
  trimmed: 'Earlier parts of this chat were dropped to make room.',
  checkpointDropped: 'The undo point for this project was dropped to make room. The change stands.',
  interrupted: { key: 'interrupted', title: 'The reply was interrupted.', lines: ['The page was reloaded part-way through a reply.', 'Retry continues the same message.'] },
  leaving: 'You opened another project.',
  joined: 'An earlier chat in this project ends here',
  notKept: 'The chat you had here could not be kept. This project’s chat is open in another tab, and a project has one chat.',
};

export function describeLeaving(name: string): string { return `The agent is still working. Stop it and open ${name}?`; }

/** The transcript as data: each element with its class, its data and its text, without its buttons. */
export function toNodes(parent: ParentNode): TranscriptNode[] {
  const out: TranscriptNode[] = [];
  for (const element of Array.from(parent.children) as HTMLElement[]) {
    if (element.tagName === 'BUTTON' || element.dataset.transient !== undefined) continue;
    const node: TranscriptNode = { tag: element.tagName.toLowerCase() };
    if (element.className) node.cls = element.className;
    const data = { ...element.dataset } as Record<string, string>;
    if (Object.keys(data).length) node.data = data;
    if (element.children.length) node.kids = toNodes(element); else node.text = element.textContent ?? '';
    out.push(node);
  }
  return out;
}

/** The tags a transcript is made of: a stored one is drawn with these and nothing else. */
const TAGS = new Set(['p', 'div', 'span', 'strong', 'details', 'summary', 'pre']);

export function fromNodes(doc: Document, nodes: TranscriptNode[]): HTMLElement[] {
  return nodes.filter((node) => TAGS.has(node.tag)).map((node) => {
    const element = doc.createElement(node.tag);
    if (node.cls) element.className = node.cls;
    for (const [name, value] of Object.entries(node.data ?? {})) element.dataset[name] = String(value);
    if (node.kids) element.append(...fromNodes(doc, node.kids)); else element.textContent = node.text ?? '';
    if (element.classList.contains('pg-chat-divider')) element.setAttribute('role', 'separator');
    return element;
  });
}

/** What the transcript says where one chat ends and the next begins. */
export const HANDOVER_TEXT = {
  writing: 'Writing notes for a new chat…',
  ready: 'This chat is full. Your next message continues in a new chat.',
  divider: 'Continued in a new chat',
  withNote: 'This chat was full. The new one starts from notes on it and from the project.',
  withoutNote: 'This chat was full, and its notes could not be written. The new one starts from the project alone, so say again anything it should know.',
  carried: ' Your last request carries on there.',
  tooLarge: 'This request did not fit in a new chat either. Ask for it in smaller steps.',
};

export function describeHandover(handover: { note: string | null; carried: boolean }): string {
  return `${handover.note === null ? HANDOVER_TEXT.withoutNote : HANDOVER_TEXT.withNote}${handover.carried ? HANDOVER_TEXT.carried : ''}`;
}

const list = (names: string[]) => names.join(', ');

/** One line for what a revert would undo. */
export function describeChanges(summary: CheckpointSummary): string {
  const parts: string[] = [];
  if (summary.projectsChanged.length) parts.push(`edited ${list(summary.projectsChanged)}`);
  if (summary.projectsAdded.length) parts.push(`created ${list(summary.projectsAdded)}`);
  if (summary.projectsRemoved.length) parts.push(`removed ${list(summary.projectsRemoved)}`);
  if (summary.projectSwitched) parts.push('switched project');
  if (summary.entryChanged) parts.push('changed the open file');
  if (summary.facesChanged) parts.push('changed chip faces');
  if (summary.preloadsChanged) parts.push('changed memory preloads');
  return parts.length ? `The agent ${parts.join(', ')}.` : 'The agent made changes.';
}

const and = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A confirmation in the boards' words: exactly what will happen, and what each answer does. */
export function describeConfirmation(confirmation: Confirmation): { title: string; body: string; yes: string; no: string; waiting: string } {
  const waiting = 'Waiting for your answer…';
  if (confirmation.kind === 'delete_files') {
    const many = confirmation.files.length !== 1;
    return {
      title: `Delete ${and(confirmation.files)}?`,
      body: many ? 'The agent wants to delete these files. Revert brings them back until you keep the change.' : 'The agent wants to delete this file. Revert brings it back until you keep the change.',
      yes: many ? 'Delete files' : 'Delete file', no: 'Don’t delete', waiting,
    };
  }
  return {
    title: `Create a new project “${confirmation.finalName ?? confirmation.name}”?`,
    body: `${confirmation.stays ?? 'This project'} stays as it is. The agent then works only in the new project.`,
    yes: 'Create project', no: 'Use this project', waiting,
  };
}

/** A tool call as one short line: what it was, on what. */
export function describeTool(name: string, input: Record<string, unknown>): string {
  const short = name.replace(/^circ_/, '').replace(/_/g, ' ');
  if (name === 'circ_update_project' && Array.isArray(input.operations)) {
    const ops = input.operations.filter((op): op is Record<string, unknown> => op !== null && typeof op === 'object');
    return ops.map((op) => `${String(op.kind)} ${String(op.name)}${op.kind === 'rename' ? ` → ${String(op.newName)}` : ''}`).join(', ') || short;
  }
  const target = input.name ?? input.file ?? input.memory ?? input.query;
  return typeof target === 'string' ? `${short} ${target}` : short;
}

export function mountPanel(root: HTMLElement, agent: DevAgent): { destroy(): void } {
  const doc = root.ownerDocument;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => { const node = doc.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const button = (label: string, className = 'pg-btn'): HTMLButtonElement => { const node = make('button', className, label); node.type = 'button'; return node; };

  const style = make('style', '');
  style.textContent = STYLE;
  const block = make('div', 'pg-side-block pg-chat');
  block.dataset.agentChat = '';
  const title = make('h3', 'pg-side-title', 'Chat (prototype)');
  const log = make('div', 'pg-chat-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');
  const ask = make('div', 'pg-chat-card');
  ask.hidden = true;
  ask.dataset.card = 'ask';
  const leave = make('div', 'pg-chat-card');
  leave.hidden = true;
  leave.dataset.card = 'leave';
  const held = make('p', 'pg-chat-note');
  held.hidden = true;
  held.dataset.keeping = '';
  const review = make('div', 'pg-chat-card');
  review.hidden = true;
  review.dataset.card = 'review';
  const input = make('textarea', 'pg-chat-input');
  input.setAttribute('aria-label', 'Message to the agent');
  input.placeholder = 'Message the agent';
  const send = button('Send', 'pg-btn pg-btn-primary');
  send.dataset.action = 'send';
  const stop = button('Stop');
  stop.hidden = true;
  const retry = button('Try again');
  retry.hidden = true;
  const fresh = button('New chat');
  const controls = make('div', 'pg-chat-row');
  controls.append(send, stop, retry, fresh);
  const meta = make('p', 'pg-chat-meta');
  block.append(style, title, log, ask, leave, review, held, input, controls, meta);
  root.prepend(block);

  let streaming: HTMLElement | null = null;
  /** The line that says a chat's notes are being written, while it is shown. */
  let writing: HTMLElement | null = null;
  let shown = '';
  let cost = 0;
  let priced = true;
  let rounds = 0;
  const steps = new Map<string, HTMLElement>();
  /** The line above the steps of the current message, and what it counts. */
  let work: { node: HTMLElement; tools: number } | null = null;
  let turnStarted = 0;
  const counted = (line: HTMLElement): HTMLElement => {
    if (!work) { const node = make('p', 'pg-chat-work'); node.dataset.work = 'working'; log.insertBefore(node, line); work = { node, tools: 0 }; }
    work.tools += 1;
    work.node.textContent = describeWork('working', work.tools);
    return line;
  };
  // What the current message has come to, for the words of a turn that ends short.
  let answered = 0;
  let unchecked = 0;
  let lastCheck: Standing['check'] = null;
  /** The reader's message of the current turn: its text and its place in the transcript. */
  let pending: { text: string; bubble: HTMLElement } | null = null;
  let ended: Extract<LoopEvent, { type: 'end' }> | null = null;
  /** The reader is leaving for another project and agreed to stop the turn for it. */
  let leaving = false;
  let waking: HTMLElement | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Seconds until a rate limit lets the reader send again. */
  let wait = 0;
  let waitTimer: ReturnType<typeof setInterval> | null = null;
  const standing = (): Standing => ({ changed: agent.state().checkpoint.open, check: lastCheck, unchecked });
  const awake = () => { if (wakeTimer !== null) clearTimeout(wakeTimer); wakeTimer = null; waking?.remove(); waking = null; };
  const endWait = () => { if (waitTimer !== null) clearInterval(waitTimer); waitTimer = null; wait = 0; send.textContent = 'Send'; };
  const startWait = (seconds: number) => {
    endWait();
    wait = seconds;
    send.textContent = sendAgainIn(wait);
    waitTimer = setInterval(() => { wait = Math.max(0, wait - 1); send.textContent = sendAgainIn(wait); if (wait === 0 && waitTimer !== null) { clearInterval(waitTimer); waitTimer = null; } refresh(); }, 1000);
  };
  /** A state of the panel: a title, what it means, and at most one thing to do about it. */
  const showState = (state: PanelState, kind: 'info' | 'error'): HTMLElement => {
    const node = make('div', 'pg-chat-note pg-chat-state');
    node.dataset.kind = kind;
    node.dataset.state = state.key;
    node.append(make('strong', '', state.title), ...state.lines.map((line) => make('span', '', line)));
    if (state.action === 'continue') {
      const go = button('Continue');
      go.dataset.action = 'continue';
      go.addEventListener('click', () => { go.remove(); void submit('Continue.'); });
      node.append(go);
    }
    return add(node);
  };
  const add = (node: HTMLElement) => { log.append(node); log.scrollTop = log.scrollHeight; return node; };
  const note = (text: string, kind: 'info' | 'error' = 'info') => { const node = make('p', 'pg-chat-note', text); node.dataset.kind = kind; return add(node); };

  function refresh(): void {
    const state = agent.state();
    send.hidden = state.busy;
    stop.hidden = !state.busy;
    const closed = state.readOnly || state.loading;
    input.disabled = state.full || closed;
    send.disabled = state.full || wait > 0 || closed;
    fresh.disabled = state.busy || closed;
    retry.disabled = closed;
    // Where the chat is kept is said only when it is not where the reader would expect.
    const keeping = state.readOnly ? KEEPING_TEXT.otherTab : state.kept === 'memory' && log.childElementCount > 0 ? KEEPING_TEXT.memory : '';
    held.hidden = keeping === '';
    held.textContent = keeping;
    held.dataset.keeping = state.readOnly ? 'other-tab' : keeping ? 'memory' : '';
    meta.textContent = rounds === 0 ? '' : `${rounds} model call${rounds === 1 ? '' : 's'}${priced ? ` · $${cost.toFixed(4)}` : ''}`;
    renderReview(state.busy, state.checkpoint);
  }

  function renderReview(busy: boolean, checkpoint: ReturnType<DevAgent['state']>['checkpoint']): void {
    // Keep and Revert are offered once the agent has stopped: reverting under a running turn would race it.
    if (busy || !checkpoint.open || !checkpoint.summary) { review.hidden = true; review.replaceChildren(); delete review.dataset.warned; shown = ''; return; }
    if (!review.hidden && review.dataset.warned === 'true') return;
    // Drawn again only when what it says changes: a button replaced under the pointer loses its click.
    const text = describeChanges(checkpoint.summary);
    if (!review.hidden && shown === text) return;
    shown = text;
    review.hidden = false;
    const keep = button('Keep', 'pg-btn pg-btn-primary');
    const revert = button('Revert');
    keep.dataset.action = 'keep';
    revert.dataset.action = 'revert';
    const row = make('div', 'pg-chat-row');
    row.append(keep, revert);
    review.replaceChildren(make('p', '', text), row);
    keep.addEventListener('click', () => { agent.keep(); refresh(); });
    revert.addEventListener('click', () => {
      const outcome = agent.revert();
      if (outcome.reverted || !outcome.readerChanges) { refresh(); return; }
      // The reader edited too. Nothing was undone; say what a revert costs, and ask.
      review.dataset.warned = 'true';
      shown = '';
      const anyway = button('Revert anyway');
      const cancel = button('Cancel', 'pg-btn pg-btn-primary');
      anyway.dataset.action = 'revert-anyway';
      cancel.dataset.action = 'cancel-revert';
      const choices = make('div', 'pg-chat-row');
      choices.append(cancel, anyway);
      review.replaceChildren(make('p', '', 'You have edited the project since the agent started. Reverting puts everything back to how it was before the agent began, and your own edits since then are lost too.'), choices);
      anyway.addEventListener('click', () => { agent.revert({ discardReaderChanges: true }); delete review.dataset.warned; refresh(); });
      cancel.addEventListener('click', () => { delete review.dataset.warned; review.hidden = true; refresh(); });
    });
  }

  const off = agent.on((event: LoopEvent) => {
    awake();
    if (event.type === 'text') {
      if (!streaming) { streaming = make('p', 'pg-chat-msg'); streaming.dataset.from = 'agent'; add(streaming); }
      streaming.textContent += event.text;
      log.scrollTop = log.scrollHeight;
    } else if (event.type === 'tool') {
      streaming = null;
      // A change counts as unchecked from the moment it starts: its build check arrives before the call is reported done.
      if (event.state === 'running' && COMPILE_AFTER.has(event.name)) unchecked += 1;
      if (event.state === 'running') { const line = make('p', 'pg-chat-step', describeTool(event.name, event.input)); line.dataset.state = 'running'; steps.set(event.id, counted(add(line))); }
      else {
        const line = steps.get(event.id) ?? counted(add(make('p', 'pg-chat-step', event.name.replace(/^circ_/, '').replace(/_/g, ' '))));
        line.dataset.state = event.state;
        if (event.result) line.dataset.result = event.result;
        if (event.state !== 'done' && steps.has(event.id) && COMPILE_AFTER.has(event.name)) unchecked = Math.max(0, unchecked - 1);
        if (event.state !== 'done') line.textContent += event.state === 'declined' ? ' · you said no' : event.state === 'not_run' ? ' · not run' : ` · failed${event.code ? ` (${event.code})` : ''}`;
      }
    } else if (event.type === 'check') {
      const said = describeCheck(event.check);
      const line = make('p', 'pg-chat-step', said.name);
      line.dataset.state = event.check.built ? 'done' : 'failed';
      if (said.result) line.dataset.result = said.result;
      counted(add(line));
      if (!event.check.unavailable) { lastCheck = { built: event.check.built, errors: event.check.errors }; unchecked = 0; }
    } else if (event.type === 'prompt_limit') {
      streaming = null;
      // With hand-over on the reader is not asked to do anything: the divider says what happened when the next chat opens.
      if (!agent.state().handover) note(`This chat has grown long: its last call read ${event.promptTokens.toLocaleString('en-US')} tokens, over the limit of ${event.limit.toLocaleString('en-US')}. It ends with this reply. Start a new chat to continue; the project keeps its changes.`, 'error');
    } else if (event.type === 'round') {
      streaming = null;
      rounds += 1;
      answered += 1;
      if (event.costUsd === null) priced = false; else cost += event.costUsd;
    } else {
      streaming = null;
      // The note was written at the end of an answer: the new chat opens with the reader's next message.
      if (writing) { writing.textContent = HANDOVER_TEXT.ready; writing.dataset.handover = 'ready'; delete writing.dataset.transient; }
      retry.hidden = true;
      // The loop is still inside the turn while it says so. What the end means is drawn once the turn has let go.
      ended = event;
      setTimeout(settle, 0);
    }
    refresh();
  });

  /** Draw how the last turn ended. Called when the turn's promise settles, and once more from a timer for a turn the panel did not start. */
  function settle(): void {
    const event = ended;
    if (!event || agent.state().busy) return;
    ended = null;
    if (work) {
      const short = event.reason === 'stopped' || event.reason === 'error';
      work.node.dataset.work = short ? 'stopped' : 'worked';
      work.node.textContent = describeWork(short ? 'stopped' : 'worked', work.tools, (Date.now() - turnStarted) / 1000);
      work = null;
    }
    {
      if (event.reason === 'error') {
        const error = event.error ?? { code: 'INTERNAL_ERROR' as const, message: 'The agent service failed.', retryable: false };
        // Blocked before the model saw it: the message goes back to the reader, to send when the block lifts.
        const kept = isBlock(error.code) && answered === 0 && pending !== null && agent.withdraw();
        if (kept && pending) { pending.bubble.dataset.state = 'unsent'; if (input.value.trim() === '') input.value = pending.text; }
        const state = describeError(error, { kept, standing: standing(), now: Date.now() });
        showState(state, 'error');
        if (state.action === 'retry') { retry.textContent = error.code === 'STREAM_DROPPED' ? 'Retry' : 'Try again'; retry.hidden = false; }
        const seconds = error.code === 'RATE_LIMITED' ? retryWait(error) : null;
        if (kept && seconds !== null && seconds > 0) startWait(seconds);
      }
      else if (event.reason === 'stopped') { const state = describeStopped(standing()); showState(leaving ? { ...state, lines: [KEEPING_TEXT.leaving, ...state.lines] } : state, 'info'); leaving = false; }
      else if (event.reason === 'round_cap') showState(describeRoundCap(standing()), 'info');
      else if (event.reason === 'chat_full' && agent.state().handover) note(HANDOVER_TEXT.tooLarge, 'error');
      else if (END_NOTE[event.reason]) note(END_NOTE[event.reason]!);
    }
    refresh();
  }

  // One chat ends and the next begins in the same transcript: what was said stays readable above the line.
  const offHandover = agent.onHandover((event: HandoverEvent) => {
    streaming = null;
    awake();
    if (event.phase === 'writing') { writing ??= note(HANDOVER_TEXT.writing); writing.dataset.handover = 'writing'; writing.dataset.transient = ''; return; }
    writing?.remove();
    writing = null;
    const divider = make('div', 'pg-chat-divider', HANDOVER_TEXT.divider);
    divider.setAttribute('role', 'separator');
    divider.dataset.chat = String(event.chats);
    add(divider);
    note(describeHandover(event)).dataset.handover = event.note === null ? 'no-note' : 'note';
    // Development only: the note the new chat starts from, folded, for whoever is judging hand-overs.
    if (agent.state().showNotes && event.note !== null) {
      const folded = make('details', 'pg-chat-handnote');
      folded.append(make('summary', '', 'Hand-over note (development)'), make('pre', '', event.note));
      add(folded);
    }
    refresh();
  });

  agent.confirmWith((confirmation) => new Promise<boolean>((resolve) => {
    const said = describeConfirmation(confirmation);
    const allow = button(said.yes, 'pg-btn pg-btn-primary');
    const deny = button(said.no);
    allow.dataset.action = 'allow';
    deny.dataset.action = 'deny';
    const row = make('div', 'pg-chat-row');
    row.append(deny, allow);
    ask.replaceChildren(make('strong', '', said.title), make('p', '', said.body), row, make('p', 'pg-chat-wait', said.waiting));
    ask.dataset.kind = confirmation.kind;
    ask.hidden = false;
    const answer = (value: boolean) => { ask.hidden = true; ask.replaceChildren(); resolve(value); };
    allow.addEventListener('click', () => answer(true));
    deny.addEventListener('click', () => answer(false));
    deny.focus();
  }));

  async function submit(said?: string): Promise<void> {
    const text = (said ?? input.value).trim();
    if (!text || agent.state().busy || wait > 0) return;
    if (said === undefined) input.value = '';
    retry.hidden = true;
    endWait();
    // A message that was blocked and is now sent again appears once.
    for (const unsent of log.querySelectorAll('.pg-chat-msg[data-state="unsent"]')) unsent.remove();
    for (const spent of log.querySelectorAll('[data-action="continue"]')) spent.remove();
    const mine = make('p', 'pg-chat-msg', text);
    mine.dataset.from = 'reader';
    add(mine);
    pending = { text, bubble: mine };
    work = null;
    turnStarted = Date.now();
    answered = 0;
    unchecked = 0;
    lastCheck = null;
    // A service that is waking says nothing for a while: say so, until anything arrives.
    wakeTimer = setTimeout(() => { wakeTimer = null; waking = add(make('div', 'pg-chat-note pg-chat-state')); waking.dataset.state = 'cold_start'; waking.dataset.transient = ''; waking.append(make('strong', '', COLD_START.title), make('span', '', COLD_START.line)); }, COLD_START.afterMs);
    const running = agent.send(text);
    refresh();
    try { await running; } catch (error) { awake(); note(error instanceof Error ? error.message : 'The message could not be sent.', 'error'); }
    settle();
    refresh();
  }
  send.addEventListener('click', () => { void submit(); });
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void submit(); } });
  stop.addEventListener('click', () => { agent.stop(); if (!ask.hidden) { ask.querySelector<HTMLButtonElement>('[data-action="deny"]')?.click(); } });
  retry.addEventListener('click', () => { retry.hidden = true; answered = 0; work = null; turnStarted = Date.now(); const running = agent.retry(); refresh(); void running.catch(() => undefined).then(() => { settle(); refresh(); }); });
  fresh.addEventListener('click', () => { log.replaceChildren(); agent.newChat(); awake(); endWait(); pending = null; work = null; steps.clear(); streaming = null; writing = null; cost = 0; rounds = 0; priced = true; retry.hidden = true; refresh(); });
  // The reader's own edits change what the review card must say; look again when they return to the panel.
  // ---- the chat of one project put away, and another brought out ----
  const reset = () => { awake(); endWait(); ended = null; pending = null; work = null; leaving = false; steps.clear(); streaming = null; writing = null; answered = 0; unchecked = 0; lastCheck = null; retry.hidden = true; ask.hidden = true; leave.hidden = true; leave.replaceChildren(); };
  agent.attachPanel({
    take: () => { settle(); return { transcript: toNodes(log), meta: { rounds, cost, priced } }; },
    show: (view: PanelView) => {
      reset();
      log.replaceChildren(...fromNodes(doc, view.transcript));
      // Steps a reload cut short are not still going.
      for (const left of log.querySelectorAll<HTMLElement>('.pg-chat-work[data-work="working"]')) { left.dataset.work = 'stopped'; left.textContent = (left.textContent ?? '').replace(/^Working/, 'Stopped'); }
      ({ rounds, cost, priced } = view.meta);
      if (view.trimmed) { const first = make('p', 'pg-chat-note', KEEPING_TEXT.trimmed); first.dataset.transient = ''; log.prepend(first); }
      if (view.checkpointDropped) note(KEEPING_TEXT.checkpointDropped);
      if (view.notKept) { const lost = note(KEEPING_TEXT.notKept, 'error'); lost.dataset.keeping = 'not-kept'; lost.dataset.transient = ''; }
      if (view.interrupted) { showState(KEEPING_TEXT.interrupted, 'error'); retry.textContent = 'Retry'; retry.hidden = false; }
      log.scrollTop = log.scrollHeight;
      refresh();
    },
    earlier: (transcript) => {
      const divider = make('div', 'pg-chat-divider', KEEPING_TEXT.joined);
      divider.setAttribute('role', 'separator');
      divider.dataset.joined = '';
      log.prepend(...fromNodes(doc, transcript), divider);
    },
    askSwitch: (name) => new Promise<boolean>((resolve) => {
      const go = button('Stop and switch');
      const stay = button('Stay', 'pg-btn pg-btn-primary');
      go.dataset.action = 'stop-and-switch';
      stay.dataset.action = 'stay';
      const row = make('div', 'pg-chat-row');
      row.append(stay, go);
      leave.replaceChildren(make('p', '', describeLeaving(name)), row);
      leave.hidden = false;
      const answer = (value: boolean) => { leave.hidden = true; leave.replaceChildren(); leaving = value; resolve(value); };
      go.addEventListener('click', () => answer(true));
      stay.addEventListener('click', () => answer(false));
      stay.focus();
    }),
  });
  const offChange = agent.onChange(() => refresh());
  const onFocus = () => refresh();
  block.addEventListener('focusin', onFocus);
  block.addEventListener('pointerenter', onFocus);
  refresh();

  return { destroy: () => { off(); offHandover(); offChange(); awake(); endWait(); block.remove(); } };
}
