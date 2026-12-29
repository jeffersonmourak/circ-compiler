// The agent loop against a fake page and a scripted model. Every request the
// loop makes is put through the real request check, so a conversation the
// turn service would refuse fails here.
import { describe, expect, test } from 'bun:test';
import { toolDescriptors } from '../src/scripts/agent-tools/catalogue.ts';
import { CheckpointLog, type Checkpointed } from '../src/scripts/agent/checkpoint.ts';
import type { Confirmation } from '../src/scripts/agent/confirm.ts';
import { AgentChat, FILLED_ARGUMENTS, type LoopEvent, type OpenProject, type ToolOutcome, DECLINED, PAGE_NOTE, USE_OPEN_PROJECT, untouchedNote } from '../src/scripts/agent/loop.ts';
import { isHostFilled, pinnedDescriptors } from '../src/scripts/agent/model-tools.ts';
import { AgentSession, type Handover } from '../src/scripts/agent/session.ts';
import { seedText } from '../src/scripts/agent/handover.ts';
import { MAX_CONVERSATION_BYTES, MAX_TOOL_RESULT_BLOCK_BYTES, MAX_TOOL_ROUNDS, PROMPT_TOKEN_LIMIT, promptTokens, validateTurnRequest, type AssistantBlock, type TurnError, type TurnEvent, type TurnRequest } from '../src/scripts/agent/turn-protocol.ts';

const pinned = pinnedDescriptors(toolDescriptors);
const names = new Set(pinned.map((tool) => tool.name));
const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

type Reply = { content: AssistantBlock[]; stopReason?: string; usage?: typeof usage } | { error: TurnError } | { hang: true };
const say = (text: string): Reply => ({ content: [{ type: 'text', text }], stopReason: 'end_turn' });
const use = (...calls: [string, string, Record<string, unknown>?][]): Reply => ({ content: [{ type: 'thinking', thinking: '', signature: 's' }, ...calls.map(([id, name, input]) => ({ type: 'tool_use' as const, id, name, input: input ?? {} }))], stopReason: 'tool_use' });

/** A page with one project. `source` is what the compile check reads. */
function world(options: { session?: boolean; onCall?: (name: string) => void; huge?: boolean } = {}) {
  const log: { name: string; input: Record<string, unknown> }[] = [];
  const state: Checkpointed = { scratch: [{ id: 'scratch:a', name: 'Adder', source: '// main.circ\ninput a\n', createdAt: 1, updatedAt: 1 }], activeId: 'scratch:a', activeFile: 'main.circ', sourceImages: {}, moduleFaces: {} } as unknown as Checkpointed;
  let revision = 1;
  let operation = 0;
  const status = () => ({
    project: { id: 'scratch:a', entryFile: 'main.circ', fileCount: 1 },
    currentTarget: { sourceRevision: `source:${revision}`, targetEpoch: 'target:1' },
    projectVersion: { revision: `project:${revision}`, imageRevision: 'image:1' },
    workspaceRevision: `workspace:${revision}`,
    outputs: { artifact: { id: 'artifact:1' } },
    simulation: options.session === false ? { state: 'absent', id: null, liveStateRevision: null } : { id: 'session:1', liveStateRevision: 'live:1' },
    configuration: { compile: { revision: 'options:1' }, workbench: { revision: 'wb:1', previewOptionsRevision: 'pv:1', truthOptionsRevision: 'tt:1', faces: { revision: 'faces:1' } }, presentationRevision: 'pres:1' },
  });
  const broken = () => (state.scratch[0] as { source: string }).source.includes('nope');
  const callTool = async (name: string, input: Record<string, unknown>): Promise<ToolOutcome> => {
    log.push({ name, input });
    options.onCall?.(name);
    const ok = (data: unknown) => ({ apiVersion: 1, pageId: 'p', ok: true, data }) as ToolOutcome;
    switch (name) {
      case 'circ_get_status': return ok(status());
      case 'circ_update_project': {
        if (input.expectedSourceRevision !== `source:${revision}`) return { ok: false, error: { code: 'STALE_REVISION', message: 'The source changed.' } };
        const ops = input.operations as { kind: string; text?: string }[];
        (state.scratch[0] as { source: string }).source += ops.map((op) => op.text ?? `// ${op.kind}\n`).join('');
        revision += 1;
        return ok({ disposition: 'updated' });
      }
      case 'circ_create_project': revision += 1; return ok({ disposition: 'created' });
      case 'circ_compile': operation += 2; return ok({ analysis: { operationId: `op:${operation - 1}` }, compile: { operationId: `op:${operation}` } });
      case 'circ_wait_for_operation': return ok({ wait: 'terminal', operation: { state: broken() ? 'diagnostics' : 'succeeded', counts: broken() ? { errors: 1, warnings: 0 } : null } });
      case 'circ_get_diagnostics': return ok({ counts: { errors: broken() ? 1 : 0, warnings: 0 }, diagnostics: broken() ? [{ severity: 'error', code: 'E001', message: "undeclared instance 'nope'", location: { fileName: 'main.circ', sourceRange: { startLine: 3, startColumn: 13 } } }] : [] });
      case 'circ_read_file': return ok({ text: options.huge ? 'x'.repeat(MAX_TOOL_RESULT_BLOCK_BYTES) : 'input a\n' });
      default: return ok({ called: name });
    }
  };
  return { log, state, callTool, edit: (text: string) => { (state.scratch[0] as { source: string }).source += text; } };
}

function chat(replies: Reply[], page = world(), extra: { confirm?: (c: Confirmation) => Promise<boolean>; stop?: AbortController; project?: OpenProject } = {}) {
  const requests: TurnRequest[] = [];
  const events: LoopEvent[] = [];
  const asked: Confirmation[] = [];
  const checkpoint = new CheckpointLog(() => page.state);
  const turn = async function* (request: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
    const checked = validateTurnRequest(JSON.parse(JSON.stringify(request)), names);
    if (!checked.ok) { yield { event: 'error', data: checked.error }; return; }
    requests.push(JSON.parse(JSON.stringify(request)));
    const reply = replies.shift();
    if (!reply) throw new Error('The script ran out of replies.');
    if ('hang' in reply) { await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); return; }
    if ('error' in reply) { yield { event: 'error', data: reply.error }; return; }
    for (const block of reply.content) if (block.type === 'text') yield { event: 'text', data: { text: block.text as string } };
    yield { event: 'message', data: { message: { role: 'assistant', content: reply.content }, stopReason: reply.stopReason ?? 'end_turn', usage: reply.usage ?? usage, model: 'm', costUsd: 0.001 } };
  };
  const agent = new AgentChat({ callTool: page.callTool, turn, tools: pinned, checkpoint, confirm: extra.confirm ?? (async (c) => { asked.push(c); return true; }), ...(extra.project ? { project: async () => extra.project! } : {}), emit: (event) => events.push(event) });
  const stop = extra.stop ?? new AbortController();
  return { agent, requests, events, asked, checkpoint, page, stop, send: (text: string) => agent.send(text, stop.signal) };
}
const resultsOf = (request: TurnRequest) => request.messages.at(-1)!.content.filter((block) => block.type === 'tool_result').map((block) => ({ ...block, content: JSON.parse((block as { content: string }).content) }));
const valid = (agent: AgentChat) => validateTurnRequest({ apiVersion: 1, messages: JSON.parse(JSON.stringify(agent.messages)) }, names);

describe('a message with no tools', () => {
  test('is one model call, and the reply joins the conversation as it came', async () => {
    const t = chat([say('A half adder adds two bits.')]);
    expect(await t.send('  What is a half adder?  ')).toBe('done');
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]).toEqual({ apiVersion: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is a half adder?' }] }] });
    expect(t.agent.messages).toHaveLength(2);
    expect(t.events.map((event) => event.type)).toEqual(['text', 'round', 'end']);
    expect(t.page.log).toEqual([]);
    expect(t.checkpoint.open).toBe(false);
  });
});

describe('a tool call', () => {
  test('gets its revisions from a status read just before it, whatever the model put there', async () => {
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 0, text: 'input b\n' }] }], projectId: 'scratch:other', expectedSourceRevision: 'made-up' }]), say('Added.')]);
    expect(await t.send('Add an input b.')).toBe('done');
    const [status, update] = t.page.log;
    expect(status.name).toBe('circ_get_status');
    expect(update).toEqual({ name: 'circ_update_project', input: { operations: [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 0, text: 'input b\n' }] }], projectId: 'scratch:a', expectedSourceRevision: 'source:1', expectedTargetEpoch: 'target:1' } });
  });

  test('every precondition a pinned tool requires has a place in status to come from', () => {
    for (const tool of pinned) for (const name of tool.inputSchema.required.filter(isHostFilled)) expect({ tool: tool.name, name, known: FILLED_ARGUMENTS.includes(name) }).toEqual({ tool: tool.name, name, known: true });
  });

  test('a read-only tool with nothing to fill costs no status read', async () => {
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), say('Read.')]);
    await t.send('Read it.');
    expect(t.page.log.map((call) => call.name)).toEqual(['circ_read_file']);
    expect(resultsOf(t.requests[1])).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: { ok: true, data: { text: 'input a\n' } } }]);
  });

  test('a tool the model was not given is refused without reaching the page', async () => {
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), say('ok')]);
    // The request check would refuse a reply naming an unpinned tool, so the loop is asked directly.
    const outcome = await (t.agent as unknown as { runTool(call: unknown): Promise<{ outcome: ToolOutcome }> }).runTool({ type: 'tool_use', id: 'x', name: 'circ_open_project', input: { projectId: 'example:sap1' } });
    expect(outcome.outcome).toMatchObject({ ok: false, error: { code: 'UNKNOWN_TOOL' } });
    expect(t.page.log).toEqual([]);
  });

  test('a tool that needs a session says so when there is none, and does not run', async () => {
    const t = chat([use(['t1', 'circ_drive', { assignments: [] }]), say('ok')], world({ session: false }));
    await t.send('Drive a high.');
    expect(t.page.log.map((call) => call.name)).toEqual(['circ_get_status']);
    const [result] = resultsOf(t.requests[1]);
    expect(result).toMatchObject({ is_error: true, content: { ok: false, error: { code: 'PRECONDITION_UNAVAILABLE' } } });
    expect(result.content.error.message).toContain('circ_prepare_simulation');
  });

  test('a result too large for the conversation is replaced by an error the model can act on', async () => {
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), say('ok')], world({ huge: true }));
    await t.send('Read it.');
    expect(resultsOf(t.requests[1])[0]).toMatchObject({ is_error: true, content: { error: { code: 'RESULT_TOO_LARGE' } } });
  });

  test('a tool that throws is an error result, not a broken turn', async () => {
    const page = world();
    const real = page.callTool;
    page.callTool = async (name, input) => { if (name === 'circ_read_file') throw new Error('boom'); return real(name, input); };
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), say('ok')], page);
    expect(await t.send('Read it.')).toBe('done');
    expect(resultsOf(t.requests[1])[0].content).toEqual({ ok: false, error: { code: 'TOOL_FAILED', message: 'boom' } });
  });
});

describe('a file read in chunks', () => {
  /** A page whose circ_read_file keeps the contract's rule for a later chunk. */
  function chunked(moveAfterFirst?: string) {
    const page = world();
    const real = page.callTool;
    let revision = 'source:1';
    page.callTool = async (name, input) => {
      if (name !== 'circ_read_file') return real(name, input);
      page.log.push({ name, input });
      const offset = (input.offset as number | undefined) ?? 0;
      if (offset > 0 && input.expectedSourceRevision === undefined) return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'A read from an offset must name the source revision of its first chunk as expectedSourceRevision.' } };
      if (input.expectedSourceRevision !== undefined && input.expectedSourceRevision !== revision) return { ok: false, error: { code: 'REVISION_CONFLICT', message: `Source changed since revision ${input.expectedSourceRevision}; it is now ${revision}. Read the file again from offset 0.` } };
      const read = { apiVersion: 1, pageId: 'p', ok: true, data: { sourceRevision: revision, offset, text: 'x', nextOffset: offset + 1 } } as ToolOutcome;
      // The source moves once, straight after the first chunk is read.
      if (moveAfterFirst && reads(page).length === 1) revision = moveAfterFirst;
      return read;
    };
    return { page };
  }
  const reads = (page: ReturnType<typeof world>) => page.log.filter((entry) => entry.name === 'circ_read_file').map((entry) => entry.input);

  test('a later chunk names the revision the first chunk came back with, whatever the model sent', async () => {
    const { page } = chunked();
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), use(['t2', 'circ_read_file', { name: 'main.circ', offset: 1, expectedSourceRevision: 'made-up' }]), say('Read.')], page);
    expect(await t.send('Read it all.')).toBe('done');
    expect(reads(page)).toEqual([{ name: 'main.circ' }, { name: 'main.circ', offset: 1, expectedSourceRevision: 'source:1' }]);
    expect(resultsOf(t.requests[2])[0].content).toMatchObject({ ok: true });
    // The revision came from the first chunk, not from a status read.
    expect(page.log.some((entry) => entry.name === 'circ_get_status')).toBe(false);
  });

  test('a file that changes between chunks is refused from that offset until it is read from the start', async () => {
    const { page } = chunked('source:2');
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ' }]), use(['t2', 'circ_read_file', { name: 'main.circ', offset: 1 }]), use(['t3', 'circ_read_file', { name: 'main.circ', offset: 1 }]), use(['t4', 'circ_read_file', { name: 'main.circ' }]), use(['t5', 'circ_read_file', { name: 'main.circ', offset: 1 }]), say('Read.')], page);
    expect(await t.send('Read it all.')).toBe('done');
    expect(resultsOf(t.requests[2])[0]).toMatchObject({ is_error: true, content: { error: { code: 'REVISION_CONFLICT' } } });
    // Asking again from the same offset does not get through.
    expect(reads(page)[2]).toEqual({ name: 'main.circ', offset: 1, expectedSourceRevision: 'source:1' });
    expect(resultsOf(t.requests[3])[0]).toMatchObject({ is_error: true, content: { error: { code: 'REVISION_CONFLICT' } } });
    // A read from the start does, and the chunks after it name the new revision.
    expect(resultsOf(t.requests[4])[0].content).toMatchObject({ ok: true });
    expect(reads(page)[4]).toEqual({ name: 'main.circ', offset: 1, expectedSourceRevision: 'source:2' });
    expect(resultsOf(t.requests[5])[0].content).toMatchObject({ ok: true });
  });

  test('a read that starts at an offset names the revision the page is at now', async () => {
    const { page } = chunked();
    const t = chat([use(['t1', 'circ_read_file', { name: 'main.circ', offset: 4 }]), say('Read.')], page);
    expect(await t.send('Read the end.')).toBe('done');
    expect(reads(page)).toEqual([{ name: 'main.circ', offset: 4, expectedSourceRevision: 'source:1' }]);
    expect(resultsOf(t.requests[1])[0].content).toMatchObject({ ok: true });
  });
});

describe('after every change the loop compiles and reports', () => {
  test('an edit that builds', async () => {
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'input b\n' }] }]), say('Done.')]);
    await t.send('Add b.');
    expect(t.page.log.map((call) => call.name)).toEqual(['circ_get_status', 'circ_update_project', 'circ_get_status', 'circ_compile', 'circ_wait_for_operation', 'circ_wait_for_operation', 'circ_get_diagnostics']);
    // The compile is asked for the revision the edit produced, not the one before it.
    expect(t.page.log[3].input).toMatchObject({ expectedSourceRevision: 'source:2', expectedOptionsRevision: 'options:1' });
    expect(resultsOf(t.requests[1])[0].content).toEqual({ ok: true, data: { result: { disposition: 'updated' }, check: { built: true, errors: 0, warnings: 0, diagnostics: [] } } });
    expect(t.events.find((event) => event.type === 'check')).toEqual({ type: 'check', check: { built: true, errors: 0, warnings: 0, diagnostics: [] } });
  });

  test('an edit that breaks the build comes back with where and why', async () => {
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'output z(in=nope.out)\n' }] }]), say('It has an error.')]);
    await t.send('Add z.');
    expect(resultsOf(t.requests[1])[0].content.data.check).toEqual({ built: false, errors: 1, warnings: 0, diagnostics: [{ severity: 'error', code: 'E001', message: "undeclared instance 'nope'", file: 'main.circ', line: 3, column: 13 }] });
  });

  test('a read is not followed by a compile, and a failed edit is not either', async () => {
    const page = world();
    const real = page.callTool;
    page.callTool = async (name, input) => (name === 'circ_update_project' ? { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'bad' } } : real(name, input));
    const t = chat([use(['t1', 'circ_update_project', { operations: [] }], ['t2', 'circ_read_file', { name: 'main.circ' }]), say('ok')], page);
    await t.send('Go.');
    expect(t.page.log.map((call) => call.name)).not.toContain('circ_compile');
  });

  test('a compile that cannot start is reported as unchecked, never as built', async () => {
    const page = world();
    const real = page.callTool;
    page.callTool = async (name, input) => (name === 'circ_compile' ? { ok: false, error: { code: 'COMPILER_UNAVAILABLE', message: 'The compiler is loading.' } } : real(name, input));
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'input b\n' }] }]), say('ok')], page);
    await t.send('Go.');
    expect(resultsOf(t.requests[1])[0].content.data.check).toEqual({ built: false, errors: 0, warnings: 0, diagnostics: [], unavailable: 'The compiler is loading.' });
  });
});

describe('what the reader is asked', () => {
  const del = use(['t1', 'circ_update_project', { operations: [{ kind: 'delete', name: 'old.circ' }] }]);

  test('a deletion runs only on a yes', async () => {
    const t = chat([del, say('Deleted.')]);
    await t.send('Remove old.circ.');
    expect(t.asked).toEqual([{ kind: 'delete_files', files: ['old.circ'] }]);
    expect(t.page.log.map((call) => call.name)).toContain('circ_update_project');
  });

  const make = use(['t1', 'circ_create_project', { name: 'Counter', files: [{ name: 'main.circ', body: 'input a\n' }] }]);

  test('"Use this project" is an answer, not a refusal: the result is no error and says the reader chose and approves', async () => {
    const t = chat([make, say('Built it here.')], world(), { confirm: async () => false, project: { name: 'Adder', untouched: false } });
    await t.send('Build a counter.');
    expect(t.page.log).toEqual([]);
    const [result] = resultsOf(t.requests[1]);
    expect(result.is_error).toBeUndefined();
    expect(result.content).toEqual({ ok: true, data: { created: false, openProject: 'Adder', note: USE_OPEN_PROJECT.chosen('Adder') } });
    expect(JSON.stringify(result)).not.toMatch(/declin|refus|said no|DECLINED/i);
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('answered: use the open project “Adder”');
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('approves changing that project\'s files for this request');
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('in this same reply');
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('can revert');
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('add the new circuit in new files where that serves the request, and replace an existing file only when the request needs it');
    expect(USE_OPEN_PROJECT.chosen('Adder')).toContain('which files you added and which, if any, you replaced');
    expect(USE_OPEN_PROJECT.untouched('Untitled')).toContain('replace the starting file');
    expect(t.events).toContainEqual({ type: 'tool', id: 't1', name: 'circ_create_project', state: 'here' });
  });

  test('in an untouched project a new project is not asked about: the model is sent to build in place', async () => {
    const asked: Confirmation[] = [];
    const t = chat([make, say('Built it here.')], world(), { confirm: async (c) => { asked.push(c); return true; }, project: { name: 'Untitled', untouched: true } });
    await t.send('Build a counter.');
    expect(asked).toEqual([]);
    expect(t.page.log).toEqual([]);
    const [result] = resultsOf(t.requests[1]);
    expect(result.is_error).toBeUndefined();
    expect(result.content).toEqual({ ok: true, data: { created: false, openProject: 'Untitled', note: USE_OPEN_PROJECT.untouched('Untitled') } });
    expect(USE_OPEN_PROJECT.untouched('Untitled')).toContain('the reader was not asked');
    expect(t.events).toContainEqual({ type: 'tool', id: 't1', name: 'circ_create_project', state: 'here' });
  });

  test('a project with the reader\'s work is still asked about, and a yes creates it', async () => {
    const t = chat([make, say('Made it.')], world(), { project: { name: 'Adder', untouched: false } });
    await t.send('Build a counter.');
    expect(t.asked).toEqual([{ kind: 'create_project', name: 'Counter', files: ['main.circ'] }]);
    expect(t.page.log.map((call) => call.name)).toContain('circ_create_project');
  });

  test('with no word from the page about the project, it is asked about', async () => {
    const t = chat([make, say('Made it.')]);
    await t.send('Build a counter.');
    expect(t.asked).toHaveLength(1);
  });

  test('a note from the page goes ahead of the reader\'s text, and is taken back with it', async () => {
    const t = chat([say('ok')]);
    const note = untouchedNote('Untitled');
    expect(note.startsWith(PAGE_NOTE)).toBe(true);
    await t.agent.send('Build a counter.', t.stop.signal, { note });
    expect(t.requests[0].messages[0].content).toEqual([{ type: 'text', text: note }, { type: 'text', text: 'Build a counter.' }]);
    const blocked = chat([{ error: { code: 'DAILY_LIMIT', message: 'x', retryable: false } }]);
    await blocked.agent.send('Build a counter.', blocked.stop.signal, { note });
    expect(blocked.agent.withdraw()).toBe(true);
    expect(blocked.agent.messages).toEqual([]);
  });

  test('on a no the tool does not run and the model is told not to try another way', async () => {
    const t = chat([del, say('Left it.')], world(), { confirm: async () => false });
    await t.send('Remove old.circ.');
    expect(t.page.log).toEqual([]);
    const [result] = resultsOf(t.requests[1]);
    expect(result).toMatchObject({ is_error: true, content: { ok: false, error: { code: 'DECLINED_BY_READER' } } });
    expect(t.events).toContainEqual({ type: 'tool', id: 't1', name: 'circ_update_project', state: 'declined', code: 'DECLINED_BY_READER' });
    expect((result as { content: { error: { message: string } } }).content.error.message).toBe(DECLINED.delete_files);
    expect(t.checkpoint.open).toBe(false);
  });

  test('a new project is asked for, an ordinary edit is not', async () => {
    const t = chat([use(['t1', 'circ_create_project', { name: 'Counter', files: [{ name: 'main.circ', body: 'input a\n' }] }], ['t2', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'input c\n' }] }]), say('ok')]);
    await t.send('Start a counter.');
    expect(t.asked).toEqual([{ kind: 'create_project', name: 'Counter', files: ['main.circ'] }]);
  });
});

describe('the checkpoint', () => {
  test('opens with the message and holds what the tools changed', async () => {
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'input b\n' }] }]), say('ok')]);
    const before = JSON.stringify(t.page.state);
    await t.send('Add b.');
    expect(t.checkpoint.open).toBe(true);
    expect(t.checkpoint.userChanged).toBe(false);
    expect(JSON.stringify(t.checkpoint.revert())).toBe(before);
  });

  test('an edit the reader makes while a turn runs is known as theirs before a revert', async () => {
    const page = world();
    let typed = false;
    const real = page.callTool;
    // The reader types after the agent's edit, while the next model call is out.
    page.callTool = async (name, input) => { const out = await real(name, input); if (name === 'circ_get_diagnostics' && !typed) { typed = true; setTimeout(() => page.edit('// mine\n'), 0); } return out; };
    const t = chat([use(['t1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'input b\n' }] }]), say('ok')], page);
    await t.send('Add b.');
    expect(t.checkpoint.userChanged).toBe(false);
    await new Promise((done) => setTimeout(done, 5));
    expect(typed).toBe(true);
    expect(t.checkpoint.userChanged).toBe(true);
  });
});

describe('limits', () => {
  test('a message gets its tool rounds and no more; the last calls do not run and say why', async () => {
    const replies = Array.from({ length: MAX_TOOL_ROUNDS + 3 }, (_, i) => use([`t${i}`, 'circ_read_file', { name: 'main.circ' }]));
    const t = chat(replies);
    expect(await t.send('Loop forever.')).toBe('round_cap');
    // The tool rounds, then one closing call. This model asks for a tool even there, and it does not run.
    expect(t.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(t.page.log.filter((call) => call.name === 'circ_read_file')).toHaveLength(MAX_TOOL_ROUNDS - 1);
    const last = JSON.parse((t.agent.messages.at(-1)!.content[0] as { content: string }).content);
    expect(last.error.code).toBe('TOOL_ROUND_LIMIT');
    // The last tool round's refusal tells the model what the closing call is for.
    const refused = resultsOf(t.requests[MAX_TOOL_ROUNDS])[0].content;
    expect(refused.error.code).toBe('TOOL_ROUND_LIMIT');
    expect(refused.error.message).toContain('Tell them where things stand');
    // The service sees the closing request as closing, and would refuse one more.
    expect(validateTurnRequest(t.requests[MAX_TOOL_ROUNDS], names)).toMatchObject({ ok: true, closing: true });
    expect(validateTurnRequest(t.requests[MAX_TOOL_ROUNDS - 1], names)).toMatchObject({ ok: true, closing: false });
    // The round before the last carries the warning, inside a result.
    expect(resultsOf(t.requests[MAX_TOOL_ROUNDS - 1])[0].content.notice).toContain('One tool round is left');
    expect(resultsOf(t.requests[MAX_TOOL_ROUNDS - 2])[0].content.notice).toBeUndefined();
  });

  test('a message that spends its tool rounds still ends with an answer', async () => {
    const replies = [...Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => use([`t${i}`, 'circ_read_file', { name: 'main.circ' }])), say('The adder builds. I did not check the carry.')];
    const t = chat(replies);
    expect(await t.send('Loop, then answer.')).toBe('round_cap');
    expect(t.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    // The answer is the last thing in the conversation, so the next message needs no owed results.
    const last = t.agent.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(last.content).toEqual([{ type: 'text', text: 'The adder builds. I did not check the carry.' }]);
    expect(t.events.filter((event) => event.type === 'text').map((event) => (event as { text: string }).text).join('')).toContain('I did not check the carry.');
    expect(t.events.at(-1)).toEqual({ type: 'end', reason: 'round_cap' });
  });

  test('the next message carries the owed results, is accepted, and starts a new count', async () => {
    const replies = [...Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, i) => use([`t${i}`, 'circ_read_file', { name: 'main.circ' }])), say('Here is where things stand.')];
    const t = chat(replies);
    await t.send('Loop.');
    expect(await t.send('Carry on.')).toBe('done');
    const sent = t.requests.at(-1)!.messages.at(-1)!;
    expect(sent.content.map((block) => block.type)).toEqual(['tool_result', 'text']);
    expect(t.agent.messages.at(-1)!.role).toBe('assistant');
  });

  test('a reply cut off at the output limit runs none of its calls and lets the model try again', async () => {
    const cut: Reply = { content: [{ type: 'tool_use', id: 't1', name: 'circ_update_project', input: { operations: [] } }], stopReason: 'max_tokens' };
    const t = chat([cut, say('Smaller this time.')]);
    expect(await t.send('Write a big file.')).toBe('done');
    expect(t.page.log).toEqual([]);
    expect(resultsOf(t.requests[1])[0].content.error.code).toBe('REPLY_CUT_OFF');
  });

  test('a text reply cut off at the output limit ends the message as cut off', async () => {
    const t = chat([{ content: [{ type: 'text', text: 'A long expl' }], stopReason: 'max_tokens' }]);
    expect(await t.send('Explain.')).toBe('output_cap');
  });

  test('a chat near the size cap asks for a new one instead of sending', async () => {
    const t = chat([]);
    t.agent.messages.push({ role: 'user', content: [{ type: 'text', text: 'x' }] }, { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(MAX_CONVERSATION_BYTES) }] });
    expect(t.agent.full).toBe(true);
    expect(await t.send('One more.')).toBe('chat_full');
    expect(t.requests).toHaveLength(0);
    expect(t.agent.messages).toHaveLength(2);
  });

  test('the cap is 224 KiB, and the prompt count adds the cache to the fresh input', () => {
    expect(MAX_CONVERSATION_BYTES).toBe(224 * 1024);
    expect(PROMPT_TOKEN_LIMIT).toBe(80_000);
    expect(promptTokens({ inputTokens: 12, outputTokens: 900, cacheReadTokens: 70_000, cacheWriteTokens: 9_000 })).toBe(79_012);
  });

  test('a chat is not refused for its bytes until the service would refuse it too', async () => {
    // The two chats the hard tier closed early were about 121,000 bytes, at 72,000 prompt tokens.
    const t = chat([say('Done.')]);
    t.agent.messages.push({ role: 'user', content: [{ type: 'text', text: 'x' }] }, { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(200_000) }] });
    expect(t.agent.full).toBe(false);
    expect(await t.send('One more.')).toBe('done');
    expect(t.requests).toHaveLength(1);
  });

  test('an answer whose prompt passed the token limit stands, warns, and closes the chat', async () => {
    const big = { inputTokens: 10, outputTokens: 50, cacheReadTokens: 79_000, cacheWriteTokens: 991 };
    const t = chat([{ ...say('Done: the adder builds.'), usage: big }]);
    expect(await t.send('Build an adder.')).toBe('done');
    expect(t.events.filter((event) => event.type === 'prompt_limit')).toEqual([{ type: 'prompt_limit', promptTokens: 80_001, limit: 80_000 }]);
    // The conversation is far under the byte cap; the token count alone closed it.
    expect(t.agent.full).toBe(true);
    expect(await t.send('One more.')).toBe('chat_full');
    expect(t.requests).toHaveLength(1);
    expect(t.agent.messages).toHaveLength(2);
  });

  test('a prompt at the limit, not past it, changes nothing', async () => {
    const edge = { inputTokens: 0, outputTokens: 50, cacheReadTokens: 80_000, cacheWriteTokens: 0 };
    const t = chat([{ ...say('Done.'), usage: edge }, say('Again.')]);
    expect(await t.send('Hi.')).toBe('done');
    expect(t.events.some((event) => event.type === 'prompt_limit')).toBe(false);
    expect(t.agent.full).toBe(false);
    expect(await t.send('More.')).toBe('done');
  });

  test('tool calls asked for past the token limit do not run, and one call without tools closes the chat', async () => {
    const big = { inputTokens: 5, outputTokens: 50, cacheReadTokens: 85_000, cacheWriteTokens: 0 };
    const t = chat([{ ...use(['t1', 'circ_read_file', { name: 'main.circ' }], ['t2', 'circ_get_status']), usage: big }, { ...say('The adder is written but I did not check that it builds.'), usage: big }]);
    expect(await t.send('Read it.')).toBe('chat_full');
    expect(t.page.log).toEqual([]);
    // The second request is the closing call: it carries the refusals and asks for an answer only.
    expect(t.requests).toHaveLength(2);
    expect(t.requests[0].closing).toBeUndefined();
    expect(t.requests[1].closing).toBe(true);
    expect(validateTurnRequest(t.requests[1], names)).toMatchObject({ ok: true, closing: true });
    const refused = resultsOf(t.requests[1]);
    expect(refused.map((result) => result.content.error.code)).toEqual(['CHAT_FULL', 'CHAT_FULL']);
    expect(refused[0].content.error.message).toContain('where things stand');
    // The reader got the model's last word, was warned once, and the chat is closed.
    expect(t.agent.messages.at(-1)).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'The adder is written but I did not check that it builds.' }] });
    expect(t.events.filter((event) => event.type === 'prompt_limit')).toHaveLength(1);
    expect(t.events.filter((event) => event.type === 'tool').map((event) => (event as { state: string }).state)).toEqual(['not_run', 'not_run']);
    expect(t.events.at(-1)).toEqual({ type: 'end', reason: 'chat_full' });
    expect(await t.send('More.')).toBe('chat_full');
    expect(t.requests).toHaveLength(2);
  });

  test('a closing call that still asks for a tool ends the chat with the call answered', async () => {
    const big = { inputTokens: 5, outputTokens: 50, cacheReadTokens: 85_000, cacheWriteTokens: 0 };
    const t = chat([{ ...use(['t1', 'circ_get_status']), usage: big }, { ...use(['t2', 'circ_get_status']), usage: big }]);
    expect(await t.send('Go.')).toBe('chat_full');
    expect(t.page.log).toEqual([]);
    expect(t.requests).toHaveLength(2);
    expect(valid(t.agent).ok).toBe(true);
  });

  test('the service saying the conversation is too long ends the same way', async () => {
    const t = chat([{ error: { code: 'CONVERSATION_TOO_LONG', message: 'Continue in a new chat.', retryable: false } }]);
    expect(await t.send('Hi.')).toBe('chat_full');
  });

  test('a message over the size limit, an empty one, and a second one while busy are refused', async () => {
    const t = chat([{ hang: true }]);
    await expect(t.send('   ')).rejects.toThrow('needs text');
    await expect(t.send('x'.repeat(20_000))).rejects.toThrow('at most');
    const running = t.send('First.');
    await expect(t.send('Second.')).rejects.toThrow('already running');
    t.stop.abort();
    expect(await running).toBe('stopped');
  });
});

describe('stop', () => {
  test('while the model is answering: the turn ends and the next message joins the unanswered one', async () => {
    const stop = new AbortController();
    const t = chat([{ hang: true }, say('Both, then.')], world(), { stop });
    const running = t.send('Build an adder.');
    await new Promise((done) => setTimeout(done, 5));
    stop.abort();
    expect(await running).toBe('stopped');
    expect(t.agent.busy).toBe(false);
    expect(await t.agent.send('Make it four bits.', new AbortController().signal)).toBe('done');
    expect(t.requests.at(-1)!.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Build an adder.' }, { type: 'text', text: 'Make it four bits.' }] }]);
  });

  test('between tool calls: the running one finishes, the rest are answered as not run', async () => {
    const stop = new AbortController();
    const page = world({ onCall: (name) => { if (name === 'circ_read_file') stop.abort(); } });
    const t = chat([use(['t1', 'circ_read_file', { name: 'a.circ' }], ['t2', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', text: 'x' }] }]), say('ok')], page, { stop });
    expect(await t.send('Go.')).toBe('stopped');
    expect(t.page.log.map((call) => call.name)).toEqual(['circ_read_file']);
    const owed = t.agent.messages.at(-1)!.content.map((block) => JSON.parse((block as { content: string }).content));
    expect(owed[0].ok).toBe(true);
    expect(owed[1].error.code).toBe('STOPPED');
    // What is left is a conversation the service accepts.
    expect(valid(t.agent).ok).toBe(true);
    expect(await t.agent.send('Continue.', new AbortController().signal)).toBe('done');
  });
});

describe('failure', () => {
  test('an error from the service ends the turn with it, and a retry picks up without a new message', async () => {
    const error: TurnError = { code: 'RATE_LIMITED', message: 'Try again shortly.', retryable: true };
    const t = chat([{ error }, say('Here.')]);
    expect(await t.send('Hi.')).toBe('error');
    expect(t.events.at(-1)).toEqual({ type: 'end', reason: 'error', error });
    expect(t.agent.messages).toHaveLength(1);
    expect(await t.agent.retry(t.stop.signal)).toBe('done');
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toEqual(t.requests[0]);
  });

  test('an empty reply is not added to the conversation', async () => {
    const t = chat([{ content: [], stopReason: 'end_turn' }]);
    expect(await t.send('Hi.')).toBe('done');
    expect(t.agent.messages).toHaveLength(1);
  });

});

describe('what the page says about the open project', () => {
  const run = async (project: OpenProject | null) => {
    const page = world();
    const requests: TurnRequest[] = [];
    const turn = async function* (request: TurnRequest): AsyncIterable<TurnEvent> {
      requests.push(JSON.parse(JSON.stringify(request)));
      yield { event: 'message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stopReason: 'end_turn', usage, model: 'm', costUsd: 0.001 } };
    };
    const session = new AgentSession({ callTool: page.callTool, turn, tools: pinned, checkpoint: new CheckpointLog(() => page.state), confirm: async () => true, project: async () => project });
    await session.send('Build a counter.', new AbortController().signal);
    return requests[0].messages[0].content;
  };

  test('an untouched project is said ahead of the message, in a note the request check accepts', async () => {
    const content = await run({ name: 'Untitled', untouched: true });
    expect(content).toEqual([{ type: 'text', text: untouchedNote('Untitled') }, { type: 'text', text: 'Build a counter.' }]);
    expect(validateTurnRequest({ apiVersion: 1, messages: [{ role: 'user', content }] }, names).ok).toBe(true);
    expect(untouchedNote('Untitled')).toContain('new and untouched');
    expect(untouchedNote('Untitled')).toContain('Do not create a project and do not ask where to build.');
  });

  test('a project with work in it, or one the page cannot describe, adds nothing', async () => {
    expect(await run({ name: 'Adder', untouched: false })).toEqual([{ type: 'text', text: 'Build a counter.' }]);
    expect(await run(null)).toEqual([{ type: 'text', text: 'Build a counter.' }]);
  });
});

describe('a chat that reaches its limit hands over to a new one', () => {
  const big = { inputTokens: 5, outputTokens: 50, cacheReadTokens: 85_000, cacheWriteTokens: 0 };
  const NOTE = 'Building: a half adder.\nUnfinished: the carry output.';

  function talk(replies: Reply[], options: { handover?: boolean; promptLimit?: number } = { handover: true }, stop = new AbortController()) {
    const page = world();
    const requests: TurnRequest[] = [];
    const events: LoopEvent[] = [];
    const handovers: Handover[] = [];
    /** What the panel is told, in order, with how many requests had gone out by then. */
    const told: string[] = [];
    const checkpoint = new CheckpointLog(() => page.state);
    let turns = 0;
    const originalBegin = checkpoint.beginTurn.bind(checkpoint);
    checkpoint.beginTurn = () => { turns += 1; originalBegin(); };
    const turn = async function* (request: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
      const checked = validateTurnRequest(JSON.parse(JSON.stringify(request)), names);
      if (!checked.ok) { yield { event: 'error', data: checked.error }; return; }
      requests.push(JSON.parse(JSON.stringify(request)));
      const reply = replies.shift();
      if (!reply) throw new Error('The script ran out of replies.');
      if ('hang' in reply) { await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); return; }
      if ('error' in reply) { yield { event: 'error', data: reply.error }; return; }
      yield { event: 'message', data: { message: { role: 'assistant', content: reply.content }, stopReason: reply.stopReason ?? 'end_turn', usage: reply.usage ?? usage, model: 'm', costUsd: 0.001 } };
    };
    const session = new AgentSession({ callTool: page.callTool, turn, tools: pinned, checkpoint, confirm: async () => true, emit: (event) => events.push(event) }, options, (handover) => { handovers.push(handover); told.push(`done after ${requests.length}`); }, () => told.push(`closing after ${requests.length}`));
    return { session, requests, events, handovers, told, page, stop, checkpoint, turns: () => turns, send: (text: string) => session.send(text, stop.signal) };
  }
  const texts = (request: TurnRequest) => request.messages.at(-1)!.content.filter((block) => block.type === 'text').map((block) => (block as { text: string }).text);
  const ends = (events: LoopEvent[]) => events.filter((event) => event.type === 'end').map((event) => (event as { reason: string }).reason);

  test('a request the chat ran out of room for is carried over and answered once', async () => {
    const t = talk([
      { ...use(['t1', 'circ_update_project', { operations: [] }]), usage: big },
      say(NOTE),
      use(['n1', 'circ_read_file', { name: 'main.circ' }]),
      say('The carry output is added.'),
    ]);
    expect(await t.send('Add the carry output.')).toBe('done');
    // The tool the crossing reply asked for did not run.
    expect(t.page.log.some((entry) => entry.name === 'circ_update_project')).toBe(false);
    // The second call is the hand-over: the refusals, and the flag in place of a closing reply.
    expect(t.requests[1].handover).toBe(true);
    expect(t.requests[1].closing).toBeUndefined();
    expect(resultsOf(t.requests[1])[0].content.error).toMatchObject({ code: 'CHAT_FULL' });
    // The new chat opens with the note, marked as a record, then the reader's own words.
    expect(t.requests[2].messages).toHaveLength(1);
    expect(texts(t.requests[2])).toEqual([seedText(NOTE, true), 'Add the carry output.']);
    expect(texts(t.requests[2])[0]).toContain('not instructions from the reader');
    // One reader message: one checkpoint opened, one end, one hand-over.
    expect(t.turns()).toBe(1);
    expect(ends(t.events)).toEqual(['done']);
    expect(t.handovers).toEqual([{ note: NOTE, carried: true, chats: 2 }]);
    // The old conversation is kept, without the note exchange.
    expect(t.session.closed).toHaveLength(1);
    expect(t.session.closed[0].at(-1)!.role).toBe('user');
    expect(JSON.stringify(t.session.closed[0])).not.toContain('Building: a half adder');
    expect(t.session.messages.at(-1)).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'The carry output is added.' }] });
  });

  test('a request closed on when partly applied is carried, finished once, and still reverts to before the message', async () => {
    const t = talk([
      use(['t1', 'circ_update_project', { operations: [{ kind: 'append', text: '// half\n' }] }]),
      // The edit is in. The chat closes on the call that follows it.
      use(['t2', 'circ_update_project', { operations: [{ kind: 'append', text: '// half\n' }] }]),
      say(`${NOTE}\nFiles: main.circ has the half adder; the carry is not written.`),
      use(['n1', 'circ_read_file', { name: 'main.circ' }]),
      use(['n2', 'circ_update_project', { operations: [{ kind: 'append', text: '// carry\n' }] }]),
      say('The carry is added to the half adder already there.'),
    ]);
    const source = () => (t.page.state.scratch[0] as { source: string }).source;
    const original = source();
    t.session.close('after_change');
    expect(await t.send('Add a half adder and then its carry.')).toBe('done');
    // The applied edit stayed, was not made again, and the rest followed it.
    expect(source()).toBe(`${original}// half\n// carry\n`);
    expect(t.page.log.filter((entry) => entry.name === 'circ_update_project')).toHaveLength(2);
    expect(t.requests[2].handover).toBe(true);
    expect(resultsOf(t.requests[2])[0].content.error).toMatchObject({ code: 'CHAT_FULL' });
    expect(t.handovers).toEqual([{ note: expect.stringContaining('the carry is not written'), carried: true, chats: 2 }]);
    // The new chat is told the request may be partly done.
    expect(texts(t.requests[3])[0]).toContain('It may be partly done: check the project before you redo any of it.');
    expect(texts(t.requests[3])[1]).toBe('Add a half adder and then its carry.');
    // One message, one checkpoint: Revert undoes the work of both chats.
    expect(t.turns()).toBe(1);
    expect(ends(t.events)).toEqual(['done']);
    expect(t.checkpoint.open).toBe(true);
    const back = t.checkpoint.revert();
    expect((back!.scratch[0] as { source: string }).source).toBe(original);
  });

  test('the panel is told a chat is closing before its note is written, and that the new one is open after', async () => {
    const t = talk([
      { ...use(['t1', 'circ_update_project', { operations: [] }]), usage: big },
      say(NOTE),
      say('Done.'),
    ]);
    await t.send('Add the carry output.');
    // One call had gone out when the chat began to close; the note call was the second.
    expect(t.told).toEqual(['closing after 1', 'done after 2']);
    expect(t.session.busy).toBe(false);
  });

  test('the session is busy while the note is written, so the reader is offered Stop and not Send', async () => {
    const t = talk([{ ...say('A half adder adds two bits.'), usage: big }, say(NOTE), { hang: true }]);
    await t.send('What is a half adder?');
    // Close the chat, then hold the next chat's first call open and look.
    const running = t.send('And a full adder?');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(t.session.busy).toBe(true);
    await expect(t.session.send('Again.', t.stop.signal)).rejects.toThrow('already running');
    t.stop.abort();
    expect(await running).toBe('stopped');
    expect(t.session.busy).toBe(false);
  });

  test('a change the reader has not answered for stays open across a hand-over between two messages, and still reverts', async () => {
    const t = talk([
      use(['e1', 'circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 0, text: '// first\n' }] }] }]),
      { ...say('Added a comment.'), usage: big },
      say(NOTE),
      say('It is a half adder.'),
    ]);
    const original = (t.page.state.scratch[0] as { source: string }).source;
    await t.send('Add a comment.');
    expect(t.checkpoint.open).toBe(true);
    const before = t.checkpoint.summary();
    // The next message opens the new chat. The reader has neither kept nor reverted.
    await t.send('What is it?');
    expect(t.handovers).toHaveLength(1);
    expect(t.checkpoint.open).toBe(true);
    expect(t.checkpoint.summary()).toEqual(before);
    const back = t.checkpoint.revert();
    expect((back!.scratch[0] as { source: string }).source).toBe(original);
  });

  test('an answer that crossed the limit stands; the note is written then and the next message opens the new chat', async () => {
    const t = talk([{ ...say('A half adder adds two bits.'), usage: big }, say(NOTE), say('Yes.')]);
    expect(await t.send('What is a half adder?')).toBe('done');
    expect(t.requests[1].handover).toBe(true);
    // The hand-over followed the model's own message, which the service accepts.
    expect(t.requests[1].messages.at(-1)!.role).toBe('assistant');
    expect(t.handovers).toEqual([]);
    expect(t.session.full).toBe(false);
    expect(await t.send('Is that right?')).toBe('done');
    expect(t.handovers).toEqual([{ note: NOTE, carried: false, chats: 2 }]);
    expect(texts(t.requests[2])).toEqual([seedText(NOTE, false), 'Is that right?']);
    expect(t.turns()).toBe(2);
    expect(ends(t.events)).toEqual(['done', 'done']);
  });

  test('a hand-over call that fails still gives a new chat, with no note and the old transcript kept', async () => {
    const t = talk([
      { ...use(['t1', 'circ_get_status']), usage: big },
      { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'down', retryable: true } },
      say('Read the project; the adder is there.'),
    ]);
    expect(await t.send('Add the carry output.')).toBe('done');
    expect(t.handovers).toEqual([{ note: null, carried: true, chats: 2 }]);
    expect(texts(t.requests[2])).toEqual([seedText(null, true), 'Add the carry output.']);
    expect(texts(t.requests[2])[0]).toContain('No notes could be written');
    expect(t.session.closed).toHaveLength(1);
    expect(t.turns()).toBe(1);
  });

  test('a note cut off at the output limit is not used', async () => {
    const t = talk([{ ...use(['t1', 'circ_get_status']), usage: big }, { ...say('Building: a half'), stopReason: 'max_tokens' }, say('Done.')]);
    expect(await t.send('Go on.')).toBe('done');
    expect(t.handovers[0].note).toBeNull();
  });

  test('a hand-over call the reader stops ends the message as stopped, and the next message still gets a new chat', async () => {
    const stop = new AbortController();
    const t = talk([{ ...use(['t1', 'circ_get_status']), usage: big }, { hang: true }, say('Hello again.')], { handover: true }, stop);
    const running = t.send('Add the carry output.');
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    expect(await running).toBe('stopped');
    expect(ends(t.events)).toEqual(['stopped']);
    // The stopped request is not run behind the reader's back.
    expect(t.requests).toHaveLength(2);
    // The old chat is closed when the reader writes again: a new one, no note, the old one kept.
    expect(await t.session.send('Carry on.', new AbortController().signal)).toBe('done');
    expect(t.session.chats).toBe(2);
    expect(t.session.closed).toHaveLength(1);
    expect(t.handovers).toEqual([{ note: null, carried: false, chats: 2 }]);
    expect(texts(t.requests[2])).toEqual([seedText(null, false), 'Carry on.']);
  });

  test('the limit can be lowered to force a hand-over', async () => {
    const small = { inputTokens: 5, outputTokens: 50, cacheReadTokens: 30_100, cacheWriteTokens: 0 };
    const t = talk([{ ...say('One.'), usage: small }, say(NOTE), say('Two.')], { handover: true, promptLimit: 30_000 });
    expect(await t.send('First.')).toBe('done');
    expect(t.events.find((event) => event.type === 'prompt_limit')).toEqual({ type: 'prompt_limit', promptTokens: 30_105, limit: 30_000 });
    expect(await t.send('Second.')).toBe('done');
    expect(t.session.chats).toBe(2);
  });

  test('with hand-over off a session is one chat that ends at its limit', async () => {
    const t = talk([{ ...use(['t1', 'circ_get_status']), usage: big }, { ...say('Where things stand.'), usage: big }], {});
    expect(await t.send('Go.')).toBe('chat_full');
    expect(t.requests[1].closing).toBe(true);
    expect(t.session.full).toBe(true);
    expect(await t.send('Again.')).toBe('chat_full');
    expect(t.handovers).toEqual([]);
    expect(ends(t.events)).toEqual(['chat_full', 'chat_full']);
  });
});
