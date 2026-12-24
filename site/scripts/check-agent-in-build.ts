// Is the agent in this build exactly when it was asked for?
//
//   bun run scripts/check-agent-in-build.ts [dist]
//
// The deploy workflow runs it on what it is about to publish. With
// CIRC_AGENT_API set, the playground must name that service and the Terms and
// the Privacy policy must be pages. Without it, the build must hold none of
// the three, nor any of the agent's code. Either way a development build is
// refused. It exits 1 and says why when the build is not what was asked for.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agentApiOrigin } from '../src/utils/agent-flag.mjs';

export interface AgentCheck { asked: string | null; problems: string[] }

const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path]; }) : []);

/** What is wrong with the build in `dist` for a deploy that was given `flag` as CIRC_AGENT_API. Empty when nothing is. */
export function checkAgentInBuild(dist: string, flag: string | undefined): AgentCheck {
  const asked = agentApiOrigin(flag);
  const problems: string[] = [];
  const pagePath = resolve(dist, 'playground/index.html');
  if (!existsSync(pagePath)) return { asked, problems: [`${pagePath} is missing: this is not a build of the site.`] };
  const page = readFileSync(pagePath, 'utf8');
  const named = /data-agent-api="([^"]*)"/.exec(page)?.[1] ?? null;
  const legal = ['terms', 'privacy'].filter((slug) => existsSync(resolve(dist, slug, 'index.html')));
  const code = walk(resolve(dist, '_astro')).filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8')).join('\n');
  // Words only the agent's panel and its sign-in have.
  const agentCode = ['/v1/agent/turn', 'pg-chat-gate'].filter((word) => code.includes(word));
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
  return { asked, problems };
}

if (import.meta.main) {
  const dist = resolve(process.argv[2] ?? 'dist');
  const { asked, problems } = checkAgentInBuild(dist, process.env.CIRC_AGENT_API);
  for (const problem of problems) console.error(`FAIL  ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(asked ? `ok    the agent is in this build, for ${asked}, with /terms and /privacy` : 'ok    the agent is not in this build: CIRC_AGENT_API is not set');
}
