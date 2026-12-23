// The input schemas every agent tool publishes. Two properties are held here:
// they are plain JSON Schema (a host that forwards them to a model API is
// refused for an OpenAPI-only keyword such as `nullable`), and the two
// authoring tools spell out the shape of their file and operation items.
import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { resolve } from 'node:path';
import { AgentToolRegistry } from '../src/scripts/agent-tools/registry.ts';
import { createProjectDescriptor, updateProjectDescriptor } from '../src/scripts/agent-tools/authoring.ts';
import { highlightDescriptor, setModuleFaceDescriptor } from '../src/scripts/agent-tools/workbench.ts';
import { setMemoryPreloadDescriptor } from '../src/scripts/agent-tools/simulation.ts';
import { planMutations, type FileMutation } from '../src/scripts/playground-mutations.ts';
import type { ToolDescriptor } from '../src/scripts/playground-contract.ts';

const dir = resolve(import.meta.dir, '../src/scripts/agent-tools');

async function everyDescriptor(): Promise<ToolDescriptor[]> {
  const found: ToolDescriptor[] = [];
  for await (const file of new Glob('*.ts').scan(dir)) {
    const module = await import(resolve(dir, file)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(module)) {
      if (name.endsWith('Descriptor') && value && typeof value === 'object') found.push(value as ToolDescriptor);
    }
  }
  return found;
}

/** Every schema object under a descriptor's input schema, however nested. */
function* schemas(node: unknown): Generator<Record<string, unknown>> {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  const schema = node as Record<string, unknown>;
  yield schema;
  for (const child of Object.values((schema.properties as Record<string, unknown> | undefined) ?? {})) yield* schemas(child);
  yield* schemas(schema.items);
  for (const key of ['oneOf', 'anyOf'] as const) for (const option of (schema[key] as unknown[] | undefined) ?? []) yield* schemas(option);
}

const KEYWORDS = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'oneOf', 'anyOf', 'const', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength']);

/** One registered tool that echoes its input, so a call says only whether the schema let it through. */
const echo = (descriptor: ToolDescriptor) => new AgentToolRegistry('schema-test', [{ descriptor, handler: (input) => ({ ok: true, value: input }) }]);

describe('agent tool schemas', () => {
  test('every tool publishes plain JSON Schema', async () => {
    const all = await everyDescriptor();
    // The catalogue the page registers (`page-api.ts`): 35 tools and circ_help.
    expect(new Set(all.map((d) => d.name)).size).toBe(36);
    for (const descriptor of all) {
      for (const schema of schemas(descriptor.inputSchema)) {
        const unknown = Object.keys(schema).filter((key) => !KEYWORDS.has(key));
        expect({ tool: descriptor.name, unknown }).toEqual({ tool: descriptor.name, unknown: [] });
      }
    }
  });

  test('a value that may be null says so with a null type', async () => {
    const preload = echo(setMemoryPreloadDescriptor);
    const required = (setMemoryPreloadDescriptor.inputSchema as { required: string[] }).required;
    const base = Object.fromEntries(required.map((key) => [key, 'x']));
    expect(await preload.callTool('circ_set_memory_preload', { ...base, hex: null })).toMatchObject({ ok: true });
    expect(await preload.callTool('circ_set_memory_preload', { ...base, hex: '00ff' })).toMatchObject({ ok: true });
    expect(await preload.callTool('circ_set_memory_preload', { ...base, hex: 7 })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });

    const create = echo(createProjectDescriptor);
    expect(await create.callTool('circ_create_project', { expectedWorkspaceRevision: 'w', expectedActiveProjectId: null, expectedTargetEpoch: null })).toMatchObject({ ok: true });
    expect(await create.callTool('circ_create_project', { expectedWorkspaceRevision: 'w', expectedActiveProjectId: 'p', expectedTargetEpoch: 't' })).toMatchObject({ ok: true });
    expect(await create.callTool('circ_create_project', { expectedWorkspaceRevision: 'w', expectedActiveProjectId: 3, expectedTargetEpoch: null })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });

    for (const descriptor of [highlightDescriptor, setModuleFaceDescriptor]) expect(JSON.stringify(descriptor.inputSchema)).toContain('"type":"null"');
  });

  test('circ_create_project documents and checks its file items', async () => {
    const create = echo(createProjectDescriptor);
    const head = { expectedWorkspaceRevision: 'w', expectedActiveProjectId: null, expectedTargetEpoch: null };
    expect(await create.callTool('circ_create_project', { ...head, files: [{ name: 'main.circ', body: 'input a\noutput b = a\n' }], entryFile: 'main.circ' })).toMatchObject({ ok: true });
    for (const files of [[{ name: 'main.circ' }], [{ name: 'main.circ', source: '' }], [{ name: 'main.circ', body: '', extra: 1 }], ['main.circ'], 'main.circ']) {
      expect(await create.callTool('circ_create_project', { ...head, files })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    }
    const items = (createProjectDescriptor.inputSchema as any).properties.files.items;
    expect(items.required).toEqual(['name', 'body']);
    expect(typeof items.properties.body.description).toBe('string');
  });

  test('circ_update_project accepts each operation kind the controller plans', async () => {
    const update = echo(updateProjectDescriptor);
    const head = { projectId: 'p', expectedSourceRevision: 's', expectedTargetEpoch: 't' };
    const operations: FileMutation[] = [
      { kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 5, text: 'input' }] },
      { kind: 'create', name: 'half.circ', body: 'input a\noutput s = a\n' },
      { kind: 'create', name: 'last.circ', before: null },
      { kind: 'create', name: 'first.circ', before: 'half.circ' },
      { kind: 'rename', name: 'half.circ', newName: 'adder.circ' },
      { kind: 'delete', name: 'first.circ' },
    ];
    expect(await update.callTool('circ_update_project', { ...head, operations })).toMatchObject({ ok: true });
    // The same batch is one the planner applies, so the schema documents what runs.
    const planned = planMutations([{ name: 'main.circ', body: 'input a\noutput b = a\n' }], 'main.circ', operations);
    expect(planned.ok).toBe(true);
    if (planned.ok) expect(planned.value.files.map((file) => file.name)).toEqual(['adder.circ', 'main.circ', 'last.circ']);
  });

  test('circ_update_project refuses an operation of no kind, or with fields of another', async () => {
    const update = echo(updateProjectDescriptor);
    const head = { projectId: 'p', expectedSourceRevision: 's', expectedTargetEpoch: 't' };
    const bad: unknown[] = [
      { name: 'main.circ', body: '' },
      { kind: 'write', name: 'main.circ', body: '' },
      { kind: 'edit', name: 'main.circ' },
      { kind: 'edit', name: 'main.circ', edits: [{ from: 0, text: '' }] },
      { kind: 'edit', name: 'main.circ', edits: [{ from: '0', to: 1, text: '' }] },
      { kind: 'rename', name: 'main.circ', to: 'other.circ' },
      { kind: 'delete', name: 'main.circ', newName: 'x.circ' },
      { kind: 'create', name: 'x.circ', before: 4 },
      'delete main.circ',
    ];
    for (const operation of bad) {
      expect(await update.callTool('circ_update_project', { ...head, operations: [operation] })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    }
  });
});
