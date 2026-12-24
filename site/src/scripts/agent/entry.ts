// The agent in a build made for the hosted service (CIRC_AGENT_API, see
// `src/utils/agent-flag.mjs`). It is the same loop, chats and panel as the
// development page, with three differences: turns go to the hosted service
// with the reader's session cookie, the development hooks are not put on
// `window`, and there is no stand-in sign-in.
import type { PlaygroundPageApi } from '../playground-contract.ts';
import { installAgent, type AgentHost, type DevAgent } from './dev-entry.ts';

export function installHostedAgent(options: { api: string; host: AgentHost; page: PlaygroundPageApi; panel?: HTMLElement | null }): DevAgent {
  return installAgent({ url: options.api, host: options.host, page: options.page, panel: options.panel, credentials: 'include', auth: null, expose: false });
}
