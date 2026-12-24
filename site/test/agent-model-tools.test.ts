// The tool list the embedded agent's model is given, derived from the page's
// own contract. The turn service pins it; the page runs the calls.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toolDescriptors } from '../src/scripts/agent-tools/catalogue.ts';
import { EXCLUDED_TOOLS, isHostFilled, modelTools, pinnedDescriptors } from '../src/scripts/agent/model-tools.ts';
import { WORKSPACE_WRITERS } from '../src/scripts/agent/confirm.ts';

const tools = modelTools(toolDescriptors);
const names = tools.map((tool) => tool.name);

describe('the catalogue', () => {
  test('lists exactly the tools the page registers', () => {
    const page = readFileSync(resolve(import.meta.dir, '../src/scripts/agent-tools/page-api.ts'), 'utf8');
    const registered = new Set(page.match(/\b\w+Descriptor\b/g) ?? []);
    const catalogue = readFileSync(resolve(import.meta.dir, '../src/scripts/agent-tools/catalogue.ts'), 'utf8');
    const listed = new Set(catalogue.match(/\b\w+Descriptor\b/g) ?? []);
    listed.delete('ToolDescriptor');
    registered.delete('ToolDescriptor');
    expect([...listed].sort()).toEqual([...registered].sort());
    expect(new Set(toolDescriptors.map((d) => d.name)).size).toBe(toolDescriptors.length);
  });
});

describe('the pinned subset', () => {
  test('every exclusion names a real tool, and nothing else is dropped', () => {
    const all = toolDescriptors.map((d) => d.name);
    for (const name of Object.keys(EXCLUDED_TOOLS)) expect(all).toContain(name);
    expect(names.length).toBe(all.length - Object.keys(EXCLUDED_TOOLS).length);
    expect(names).toEqual([...names].sort());
  });

  test('the agent cannot reach another project or hand work out of the page', () => {
    for (const name of ['circ_open_project', 'circ_list_projects', 'circ_create_share_link', 'circ_download_artifact', 'circ_download_memory', 'circ_export_source']) expect(names).not.toContain(name);
    for (const name of ['circ_get_status', 'circ_read_file', 'circ_update_project', 'circ_compile', 'circ_get_diagnostics', 'circ_set_module_face', 'circ_help', 'circ_run_verification']) expect(names).toContain(name);
  });

  test('every pinned tool that changes the stored project is one the checkpoint covers', () => {
    const pinned = new Set(pinnedDescriptors(toolDescriptors).map((d) => d.name));
    for (const name of WORKSPACE_WRITERS) if (name !== 'circ_open_project') expect(pinned.has(name)).toBe(true);
  });
});

describe('what the model sees', () => {
  test('no precondition argument is left for it to fill', () => {
    for (const tool of tools) {
      for (const property of Object.keys(tool.input_schema.properties)) expect(isHostFilled(property)).toBe(false);
      for (const property of tool.input_schema.required) expect(Object.keys(tool.input_schema.properties)).toContain(property);
    }
    expect(isHostFilled('projectId')).toBe(true);
    expect(isHostFilled('expectedSourceRevision')).toBe(true);
    expect(isHostFilled('expected')).toBe(false);
    expect(isHostFilled('operations')).toBe(false);
  });

  test('the arguments that carry the work survive', () => {
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(Object.keys(byName.circ_update_project.input_schema.properties)).toEqual(['operations']);
    expect(byName.circ_update_project.input_schema.required).toEqual(['operations']);
    expect(Object.keys(byName.circ_set_module_face.input_schema.properties).sort()).toEqual(['face', 'file', 'options', 'ports', 'shown']);
    expect(byName.circ_compile.input_schema.properties).toEqual({});
    expect(byName.circ_get_status.input_schema.properties).toEqual({});
  });

  test('schemas are plain JSON Schema objects that take no extra arguments', () => {
    for (const tool of tools) {
      expect(tool.input_schema.type).toBe('object');
      expect(tool.input_schema.additionalProperties).toBe(false);
      expect(JSON.stringify(tool)).not.toContain('"nullable"');
      expect(tool.description.length).toBeGreaterThan(20);
    }
  });

  test('the list is the same bytes every time, which prompt caching depends on', () => {
    expect(JSON.stringify(modelTools([...toolDescriptors].reverse()))).toBe(JSON.stringify(tools));
  });
});
