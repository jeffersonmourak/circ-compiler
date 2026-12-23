import type { PlaygroundController, ToolDescriptor } from '../playground-contract.ts';

const revision = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;

const nullableRevision = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;
const fileName = { type: 'string', description: 'A file name such as adder.circ: letters, digits, underscore, dot and hyphen, ending in .circ.' } as const;
// The item shapes the controller accepts (`FileMutation` in
// `playground-mutations.ts`), spelled out so a caller need not guess them.
const projectFiles = {
  type: 'array',
  description: 'The project files in order. The last file is the entry unless entryFile names another.',
  items: { type: 'object', properties: { name: fileName, body: { type: 'string', description: 'The whole text of the file.' } }, required: ['name', 'body'], additionalProperties: false },
} as const;
const textEdit = {
  type: 'object',
  description: 'Replace the half-open range [from, to) of the file as it was before this operation with text. Offsets count UTF-16 code units. An edit operation needs at least one range, in ascending order and not overlapping. An offset past the end of the file means the end of the file.',
  properties: { from: { type: 'number' }, to: { type: 'number' }, text: { type: 'string' } },
  required: ['from', 'to', 'text'],
  additionalProperties: false,
} as const;
const fileOperations = {
  type: 'array',
  description: 'An array of operation objects, applied in order, all or nothing. Each item is one of the five kinds: edit, replace, create, rename, delete.',
  items: {
    oneOf: [
      { type: 'object', description: 'Edit ranges of an existing file.', properties: { kind: { const: 'edit' }, name: fileName, edits: { type: 'array', items: textEdit } }, required: ['kind', 'name', 'edits'], additionalProperties: false },
      { type: 'object', description: 'Replace the whole text of an existing file with body. Use this to rewrite a file; it needs no offsets.', properties: { kind: { const: 'replace' }, name: fileName, body: { type: 'string', description: 'The whole new text of the file.' } }, required: ['kind', 'name', 'body'], additionalProperties: false },
      { type: 'object', description: 'Create a file. Without body it gets a starter body. before names the file it is placed in front of; null appends it as the last file; left out, it goes in front of the last file.', properties: { kind: { const: 'create' }, name: fileName, body: { type: 'string' }, before: { anyOf: [fileName, { type: 'null' }] } }, required: ['kind', 'name'], additionalProperties: false },
      { type: 'object', description: 'Rename a file; imports of it are not rewritten.', properties: { kind: { const: 'rename' }, name: fileName, newName: fileName }, required: ['kind', 'name', 'newName'], additionalProperties: false },
      { type: 'object', description: 'Delete a file.', properties: { kind: { const: 'delete' }, name: fileName }, required: ['kind', 'name'], additionalProperties: false },
    ],
  },
} as const;
export const createProjectDescriptor: ToolDescriptor = { name: 'circ_create_project', description: 'Create and visibly open a scratch circ project. Read status first and supply its workspace, active-project, and target revisions.', readOnly: false, inputSchema: { type: 'object', properties: { expectedWorkspaceRevision: revision, expectedActiveProjectId: nullableRevision, expectedTargetEpoch: nullableRevision, name: revision, files: projectFiles, entryFile: revision }, required: ['expectedWorkspaceRevision', 'expectedActiveProjectId', 'expectedTargetEpoch'], additionalProperties: false } };
export const openProjectDescriptor: ToolDescriptor = { name: 'circ_open_project', description: 'Visibly open an existing circ project after reading its current project and workspace revisions.', readOnly: false, inputSchema: { type: 'object', properties: { expectedWorkspaceRevision: revision, expectedActiveProjectId: nullableRevision, expectedTargetEpoch: nullableRevision, projectId: revision, expectedRevision: revision, entryFile: revision }, required: ['expectedWorkspaceRevision', 'expectedActiveProjectId', 'expectedTargetEpoch', 'projectId', 'expectedRevision'], additionalProperties: false } };
export const updateProjectDescriptor: ToolDescriptor = { name: 'circ_update_project', description: 'Atomically edit, create, rename, or delete active project files against a source revision. Read project/status first.', readOnly: false, inputSchema: { type: 'object', properties: { projectId: revision, expectedSourceRevision: revision, expectedTargetEpoch: revision, operations: fileOperations }, required: ['projectId', 'expectedSourceRevision', 'expectedTargetEpoch', 'operations'], additionalProperties: false } };
export const selectEntryDescriptor: ToolDescriptor = { name: 'circ_select_entry', description: 'Select the visible compilation entry without reordering files. Read status first.', readOnly: false, inputSchema: { type: 'object', properties: { projectId: revision, expectedSourceRevision: revision, expectedTargetEpoch: revision, name: revision }, required: ['projectId', 'expectedSourceRevision', 'expectedTargetEpoch', 'name'], additionalProperties: false } };
export const setCompileSettingsDescriptor: ToolDescriptor = { name: 'circ_set_compile_settings', description: 'Set warnings-as-errors for the visible project using target and compile-settings revisions from status.', readOnly: false, inputSchema: { type: 'object', properties: { projectId: revision, expectedTargetEpoch: revision, expectedOptionsRevision: revision, warningsAsErrors: bool }, required: ['projectId', 'expectedTargetEpoch', 'expectedOptionsRevision', 'warningsAsErrors'], additionalProperties: false } };

export function authoringHandlers(controller: PlaygroundController) {
  return {
    createProject: (input: Record<string, unknown>) => controller.createProject(input as Parameters<PlaygroundController['createProject']>[0]),
    openProject: (input: Record<string, unknown>) => controller.openProject(input as Parameters<PlaygroundController['openProject']>[0]),
    updateProject: (input: Record<string, unknown>) => controller.updateProject(input as Parameters<PlaygroundController['updateProject']>[0]),
    selectEntry: (input: Record<string, unknown>) => controller.selectEntry(input as Parameters<PlaygroundController['selectEntry']>[0]),
    setCompileSettings: (input: Record<string, unknown>) => controller.setCompileSettings(input as Parameters<PlaygroundController['setCompileSettings']>[0]),
  };
}
