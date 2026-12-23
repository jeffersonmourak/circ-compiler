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
import type { DevAgent, HandoverEvent } from './dev-entry.ts';
import type { EndReason, LoopEvent } from './loop.ts';

const STYLE = `
.pg-chat { display: flex; flex-direction: column; gap: 10px; }
.pg-chat-log { display: flex; flex-direction: column; gap: 8px; max-height: 46vh; overflow-y: auto; }
.pg-chat-log:empty::before { content: 'Ask for a circuit, a fix or an explanation. Changes appear in the editor as they are made.'; color: var(--muted); }
.pg-chat-msg { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.pg-chat-msg[data-from='reader'] { align-self: flex-end; max-width: 92%; padding: 6px 9px; border: 1px solid var(--border); border-radius: 8px; }
.pg-chat-step { margin: 0; color: var(--muted); font: 11px var(--font-mono); overflow-wrap: anywhere; }
.pg-chat-step[data-state='failed'], .pg-chat-step[data-state='declined'], .pg-chat-note[data-kind='error'] { color: var(--error, #c0392b); }
.pg-chat-note { margin: 0; padding: 6px 9px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); }
.pg-chat-divider { display: flex; align-items: center; gap: 8px; margin: 4px 0; color: var(--muted); font: 11px var(--font-mono); }
.pg-chat-divider::before, .pg-chat-divider::after { content: ''; flex: 1; border-top: 1px solid var(--border); }
.pg-chat-card { display: flex; flex-direction: column; gap: 8px; padding: 9px; border: 1px solid var(--accent); border-radius: 8px; }
.pg-chat-card p { margin: 0; }
.pg-chat-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pg-chat-input { width: 100%; min-height: 58px; resize: vertical; box-sizing: border-box; padding: 7px 9px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--fg); font: inherit; }
.pg-chat-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.pg-chat-meta { margin: 0; color: var(--muted); font: 11px var(--font-mono); }
.pg-chat [hidden] { display: none; }
`;

const END_NOTE: Partial<Record<EndReason, string>> = {
  stopped: 'Stopped.',
  round_cap: 'The agent used all its tool rounds for this message. Send another message to let it continue.',
  output_cap: 'The reply was cut off at the output limit.',
  chat_full: 'This chat is full. Start a new chat to continue; the project keeps its changes.',
};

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

export function describeConfirmation(confirmation: Confirmation): string {
  return confirmation.kind === 'delete_files'
    ? `The agent wants to delete ${list(confirmation.files)}.`
    : `The agent wants to create a new project, "${confirmation.name}"${confirmation.files.length ? `, with ${list(confirmation.files)}` : ''}.`;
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
  const review = make('div', 'pg-chat-card');
  review.hidden = true;
  const input = make('textarea', 'pg-chat-input');
  input.setAttribute('aria-label', 'Message to the agent');
  input.placeholder = 'Message the agent';
  const send = button('Send', 'pg-btn pg-btn-primary');
  const stop = button('Stop');
  stop.hidden = true;
  const retry = button('Try again');
  retry.hidden = true;
  const fresh = button('New chat');
  const controls = make('div', 'pg-chat-row');
  controls.append(send, stop, retry, fresh);
  const meta = make('p', 'pg-chat-meta');
  block.append(style, title, log, ask, review, input, controls, meta);
  root.prepend(block);

  let streaming: HTMLElement | null = null;
  /** The line that says a chat's notes are being written, while it is shown. */
  let writing: HTMLElement | null = null;
  let shown = '';
  let cost = 0;
  let priced = true;
  let rounds = 0;
  const steps = new Map<string, HTMLElement>();
  const add = (node: HTMLElement) => { log.append(node); log.scrollTop = log.scrollHeight; return node; };
  const note = (text: string, kind: 'info' | 'error' = 'info') => { const node = make('p', 'pg-chat-note', text); node.dataset.kind = kind; return add(node); };

  function refresh(): void {
    const state = agent.state();
    send.hidden = state.busy;
    stop.hidden = !state.busy;
    input.disabled = state.full;
    send.disabled = state.full;
    fresh.disabled = state.busy;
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
    if (event.type === 'text') {
      if (!streaming) { streaming = make('p', 'pg-chat-msg'); streaming.dataset.from = 'agent'; add(streaming); }
      streaming.textContent += event.text;
      log.scrollTop = log.scrollHeight;
    } else if (event.type === 'tool') {
      streaming = null;
      if (event.state === 'running') { const line = make('p', 'pg-chat-step', describeTool(event.name, event.input)); line.dataset.state = 'running'; steps.set(event.id, add(line)); }
      else {
        const line = steps.get(event.id) ?? add(make('p', 'pg-chat-step', event.name.replace(/^circ_/, '').replace(/_/g, ' ')));
        line.dataset.state = event.state;
        if (event.state !== 'done') line.textContent += event.state === 'declined' ? ' · you said no' : event.state === 'not_run' ? ' · not run' : ` · failed${event.code ? ` (${event.code})` : ''}`;
      }
    } else if (event.type === 'check') {
      const line = make('p', 'pg-chat-step', event.check.unavailable ? `not checked: ${event.check.unavailable}` : event.check.built ? `builds${event.check.warnings ? `, ${event.check.warnings} warning${event.check.warnings === 1 ? '' : 's'}` : ''}` : `${event.check.errors} error${event.check.errors === 1 ? '' : 's'}`);
      line.dataset.state = event.check.built ? 'done' : 'failed';
      add(line);
    } else if (event.type === 'prompt_limit') {
      streaming = null;
      // With hand-over on the reader is not asked to do anything: the divider says what happened when the next chat opens.
      if (!agent.state().handover) note(`This chat has grown long: its last call read ${event.promptTokens.toLocaleString('en-US')} tokens, over the limit of ${event.limit.toLocaleString('en-US')}. It ends with this reply. Start a new chat to continue; the project keeps its changes.`, 'error');
    } else if (event.type === 'round') {
      streaming = null;
      rounds += 1;
      if (event.costUsd === null) priced = false; else cost += event.costUsd;
    } else {
      streaming = null;
      // The note was written at the end of an answer: the new chat opens with the reader's next message.
      if (writing) { writing.textContent = HANDOVER_TEXT.ready; writing.dataset.handover = 'ready'; }
      retry.hidden = !(event.reason === 'error' && event.error?.retryable);
      if (event.reason === 'error') note(event.error?.message ?? 'The agent service failed.', 'error');
      else if (event.reason === 'chat_full' && agent.state().handover) note(HANDOVER_TEXT.tooLarge, 'error');
      else if (END_NOTE[event.reason]) note(END_NOTE[event.reason]!);
    }
    refresh();
  });

  // One chat ends and the next begins in the same transcript: what was said stays readable above the line.
  const offHandover = agent.onHandover((event: HandoverEvent) => {
    streaming = null;
    if (event.phase === 'writing') { writing ??= note(HANDOVER_TEXT.writing); writing.dataset.handover = 'writing'; return; }
    writing?.remove();
    writing = null;
    const divider = make('div', 'pg-chat-divider', HANDOVER_TEXT.divider);
    divider.setAttribute('role', 'separator');
    divider.dataset.chat = String(event.chats);
    add(divider);
    note(describeHandover(event)).dataset.handover = event.note === null ? 'no-note' : 'note';
    refresh();
  });

  agent.confirmWith((confirmation) => new Promise<boolean>((resolve) => {
    const allow = button('Allow', 'pg-btn pg-btn-primary');
    const deny = button("Don't allow");
    allow.dataset.action = 'allow';
    deny.dataset.action = 'deny';
    const row = make('div', 'pg-chat-row');
    row.append(deny, allow);
    ask.replaceChildren(make('p', '', describeConfirmation(confirmation)), row);
    ask.hidden = false;
    const answer = (value: boolean) => { ask.hidden = true; ask.replaceChildren(); resolve(value); };
    allow.addEventListener('click', () => answer(true));
    deny.addEventListener('click', () => answer(false));
    deny.focus();
  }));

  async function submit(): Promise<void> {
    const text = input.value.trim();
    if (!text || agent.state().busy) return;
    input.value = '';
    retry.hidden = true;
    const mine = make('p', 'pg-chat-msg', text);
    mine.dataset.from = 'reader';
    add(mine);
    const running = agent.send(text);
    refresh();
    try { await running; } catch (error) { note(error instanceof Error ? error.message : 'The message could not be sent.', 'error'); }
    refresh();
  }
  send.addEventListener('click', () => { void submit(); });
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void submit(); } });
  stop.addEventListener('click', () => { agent.stop(); if (!ask.hidden) { ask.querySelector<HTMLButtonElement>('[data-action="deny"]')?.click(); } });
  retry.addEventListener('click', () => { retry.hidden = true; const running = agent.retry(); refresh(); void running.catch(() => undefined).then(refresh); });
  fresh.addEventListener('click', () => { agent.newChat(); log.replaceChildren(); steps.clear(); streaming = null; writing = null; cost = 0; rounds = 0; priced = true; retry.hidden = true; refresh(); });
  // The reader's own edits change what the review card must say; look again when they return to the panel.
  const onFocus = () => refresh();
  block.addEventListener('focusin', onFocus);
  block.addEventListener('pointerenter', onFocus);
  refresh();

  return { destroy: () => { off(); offHandover(); block.remove(); } };
}
