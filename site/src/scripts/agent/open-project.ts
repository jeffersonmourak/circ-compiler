// What the agent knows of the open project before it is asked to build:
// its name, and whether anything of the reader's is in it.
import { NEW_PROJECT_SOURCE } from '../../utils/playground-store.ts';
import type { OpenProject, ToolOutcome } from './loop.ts';

/** The name the page gives a project the reader starts empty: "Untitled", "Untitled 2", … */
const DEFAULT_NAME = /^Untitled( \d+)?$/;

/**
 * The open project, and whether it is untouched: one of the reader's own, still
 * under the name the page gave it, holding only the starting file with the
 * starting text. A project edited back to that text counts too: nothing of the
 * reader's is in it. Anything the page cannot read counts as touched.
 */
export async function openProject(page: { callTool(name: string, input: Record<string, unknown>): Promise<unknown> }): Promise<OpenProject | null> {
  const read = await (page.callTool('circ_read_project', {}) as Promise<ToolOutcome>);
  if (!read.ok) return null;
  const data = read.data as { project?: { name?: string; kind?: string }; files?: { name?: string }[] };
  const name = data.project?.name ?? '';
  const files = data.files ?? [];
  if (data.project?.kind !== 'scratch' || !DEFAULT_NAME.test(name) || files.length !== 1 || typeof files[0]?.name !== 'string') return { name, untouched: false };
  const file = await (page.callTool('circ_read_file', { name: files[0].name }) as Promise<ToolOutcome>);
  const text = file.ok ? (file.data as { text?: string; eof?: boolean }) : null;
  return { name, untouched: text?.eof === true && text.text === NEW_PROJECT_SOURCE };
}
