// The agent in a build made for the hosted service (CIRC_AGENT_API, see
// `src/utils/agent-flag.mjs`). It is the same loop, chats and panel as the
// development page, with these differences: turns go to the hosted service
// with the reader's session cookie, sign-in is the real one, the development
// hooks are not put on `window`, and the panel does not call itself a
// prototype. Nothing of the stand-in sign-in is imported here.
import type { PlaygroundPageApi } from '../playground-contract.ts';
import { installAgent, type AgentHost, type DevAgent } from './dev-entry.ts';
import { browserPage, createHostedAuth } from './hosted-auth.ts';

export function installHostedAgent(options: { api: string; host: AgentHost; page: PlaygroundPageApi; panel?: HTMLElement | null }): DevAgent {
  const storage = (() => { try { return window.sessionStorage; } catch { return null; } })();
  const auth = createHostedAuth({ api: options.api, fetch: (input, init) => fetch(input, init), page: browserPage(), storage });
  return installAgent({ url: options.api, host: options.host, page: options.page, panel: options.panel, credentials: 'include', auth, expose: false });
}
