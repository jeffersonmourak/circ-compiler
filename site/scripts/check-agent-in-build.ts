// Is the agent in this build exactly when it was asked for?
//
//   bun run scripts/check-agent-in-build.ts [dist]
//
// The deploy workflow runs it on what it is about to publish. With
// CIRC_AGENT_API set, the playground must name that service and the Terms and
// the Privacy policy must be pages. Without it, the build must hold none of
// the three, nor any of the agent's code. With CIRC_AGENT_PREVIEW set as
// well, the build must hold the preview gate, and without it must not: a
// build meant for preview that shows the agent to everyone is refused, and so
// is a launch that still hides it. Either way a development build is refused.
// It exits 1 and says why when the build is not what was asked for.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agentApiOrigin, agentPreviewGate } from '../src/utils/agent-flag.mjs';

export interface AgentCheck { asked: string | null; preview: boolean; problems: string[] }

const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path]; }) : []);

/** What is wrong with the build in `dist` for a deploy that was given `flag` as CIRC_AGENT_API and `previewFlag` as CIRC_AGENT_PREVIEW. Empty when nothing is. */
export function checkAgentInBuild(dist: string, flag: string | undefined, previewFlag?: string): AgentCheck {
  const asked = agentApiOrigin(flag);
  // The gate is part of the agent: without the agent there is nothing to gate.
  const preview = agentPreviewGate(previewFlag) && asked !== null;
  const problems: string[] = [];
  const pagePath = resolve(dist, 'playground/index.html');
  if (!existsSync(pagePath)) return { asked, preview, problems: [`${pagePath} is missing: this is not a build of the site.`] };
  const page = readFileSync(pagePath, 'utf8');
  const named = /data-agent-api="([^"]*)"/.exec(page)?.[1] ?? null;
  const legal = ['terms', 'privacy'].filter((slug) => existsSync(resolve(dist, slug, 'index.html')));
  const code = walk(resolve(dist, '_astro')).filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8')).join('\n');
  // Words only the agent's panel and its sign-in have.
  const agentCode = ['/v1/agent/turn', 'pg-chat-gate'].filter((word) => code.includes(word));
  // The gate, as the page says it and as the code holds it: the key's name is in a build only with the gate.
  const gated = { page: page.includes('data-agent-preview="true"'), code: code.includes('circ.agent.preview') };
  if (preview && !(gated.page && gated.code)) problems.push('CIRC_AGENT_PREVIEW is set, and the build has no preview gate: it would show the agent to everyone.');
  if (!preview && (gated.page || gated.code)) problems.push(asked ? 'CIRC_AGENT_PREVIEW is not set, and the build has the preview gate: it would hide the agent.' : 'CIRC_AGENT_API is not set, and the build has the preview gate.');
  if (page.includes('data-agent-dev') || page.includes('data-agent-url') || code.includes('__circAgentHost')) problems.push('The build holds the development agent. It was not made for a deploy.');
  if (asked) {
    if (named !== asked) problems.push(`CIRC_AGENT_API is ${asked}, and the playground names ${named ?? 'no service'}.`);
    if (legal.length !== 2) problems.push(`The agent is asked for, and the build has ${legal.length === 0 ? 'neither /terms nor /privacy' : `only /${legal[0]}`}.`);
    if (agentCode.length !== 2) problems.push('The agent is asked for, and its code is not in the build.');
  } else {
    if (named !== null) problems.push(`CIRC_AGENT_API is not set, and the playground names ${named}.`);
    if (legal.length > 0) problems.push(`CIRC_AGENT_API is not set, and the build has ${legal.map((slug) => `/${slug}`).join(' and ')}.`);
    if (agentCode.length > 0) problems.push('CIRC_AGENT_API is not set, and the agent’s code is in the build.');
    if (page.includes('data-legal')) problems.push('CIRC_AGENT_API is not set, and the playground links the Terms.');
  }
  return { asked, preview, problems };
}

if (import.meta.main) {
  const dist = resolve(process.argv[2] ?? 'dist');
  const { asked, preview, problems } = checkAgentInBuild(dist, process.env.CIRC_AGENT_API, process.env.CIRC_AGENT_PREVIEW);
  for (const problem of problems) console.error(`FAIL  ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(asked ? `ok    the agent is in this build, for ${asked}, with /terms and /privacy, ${preview ? 'behind the preview gate' : 'for everyone'}` : 'ok    the agent is not in this build: CIRC_AGENT_API is not set');
}
