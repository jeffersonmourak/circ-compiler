// The tools the embedded agent's model is given.
//
// They are the page's own agent tools (`../agent-tools/*`), with two changes
// that both ends must agree on, which is why this lives in one module:
//
//   - A subset. The tools that hand work out of the page (a share link, a
//     download, an export, the console transcript) and the two that reach
//     other projects are left out. The embedded agent works on the open
//     project only.
//   - No preconditions. The contract makes a caller echo the revisions it
//     last read (`projectId`, `expected…`) so a stale write is refused. The
//     loop reads them from status itself and fills them in, so the model does
//     not spend a round on bookkeeping. They are removed from what it sees.
//
// The service pins these definitions; the page runs the calls. A page on a
// different `AGENT_API_VERSION` is refused by the service, so the two cannot
// drift apart unnoticed.
import type { ToolDescriptor } from '../playground-contract.ts';

/** Left out of the embedded agent, with the reason. */
export const EXCLUDED_TOOLS: Record<string, string> = {
  circ_create_share_link: 'hands work out of the page',
  circ_download_artifact: 'hands work out of the page',
  circ_download_memory: 'hands work out of the page',
  circ_export_source: 'hands work out of the page',
  circ_get_transcript: 'the reader\'s console history',
  circ_list_projects: 'reaches other projects',
  circ_open_project: 'reaches other projects',
};

/** An argument the loop supplies from status. */
export function isHostFilled(property: string): boolean {
  return property === 'projectId' || /^expected[A-Z]/.test(property);
}

export interface ModelTool {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

export function pinnedDescriptors(all: readonly ToolDescriptor[]): ToolDescriptor[] {
  return all.filter((descriptor) => !(descriptor.name in EXCLUDED_TOOLS)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** A contract descriptor as the model sees it. Sorted keys and a sorted tool
 *  list keep the bytes stable from call to call, which prompt caching needs. */
export function toModelTool(descriptor: ToolDescriptor): ModelTool {
  const schema = descriptor.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([name]) => !isHostFilled(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const required = (schema.required ?? []).filter((name) => !isHostFilled(name)).sort();
  // The description is the contract's, unchanged. Where it speaks of reading
  // status or supplying revisions, the system prompt says the page does that.
  return { name: descriptor.name, description: descriptor.description, input_schema: { type: 'object', properties, required, additionalProperties: false } };
}

export function modelTools(all: readonly ToolDescriptor[]): ModelTool[] {
  return pinnedDescriptors(all).map(toModelTool);
}
