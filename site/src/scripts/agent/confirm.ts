// What the embedded agent must ask the reader before doing.
//
// The checkpoint can undo these, but a deletion and a new project are the two
// changes a reader should not discover afterwards. The loop calls
// `confirmationFor` on every tool call before running it; a non-null result is
// shown to the reader, and the tool runs only on a yes. On a no the model is
// told the reader declined.
//
// No agent tool deletes a project, so there is nothing to ask for that:
// `canDeleteProject` is false by construction and the test holds it there.

export type Confirmation =
  | { kind: 'delete_files'; files: string[] }
  /** `name` is the name the model asked for. The page adds `finalName`, the
   *  name the project will have once made unique, and `stays`, the open
   *  project's name, before the reader is asked. */
  | { kind: 'create_project'; name: string; files: string[]; finalName?: string; stays?: string };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function confirmationFor(tool: string, input: unknown): Confirmation | null {
  if (!isRecord(input)) return null;
  if (tool === 'circ_update_project') {
    const operations = Array.isArray(input.operations) ? input.operations : [];
    const files = operations.filter((op): op is Record<string, unknown> => isRecord(op) && op.kind === 'delete' && typeof op.name === 'string').map((op) => op.name as string);
    return files.length > 0 ? { kind: 'delete_files', files } : null;
  }
  if (tool === 'circ_create_project') {
    const files = Array.isArray(input.files) ? input.files.filter(isRecord).map((file) => String(file.name)) : [];
    return { kind: 'create_project', name: typeof input.name === 'string' ? input.name : 'Untitled', files };
  }
  return null;
}

/** The tools whose effect on the stored workspace the checkpoint must cover.
 *  A tool that writes to the workspace and is not listed here fails the test. */
export const WORKSPACE_WRITERS = [
  'circ_create_project',
  'circ_open_project',
  'circ_update_project',
  'circ_select_entry',
  'circ_set_memory_preload',
  'circ_set_module_face',
] as const;
