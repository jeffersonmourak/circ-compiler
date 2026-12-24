// The embedded agent is in a build only when the build is made for it. Three
// things keep it out of every other build, and each is held here:
//
//   1. The page only ever reaches agent code behind `import.meta.env.DEV`
//      or the build constant `__CIRC_AGENT_HOSTED__`. A production build
//      replaces the first with `false`; the second is `false` unless
//      CIRC_AGENT_API named the hosted service when the build was made
//      (src/utils/agent-flag.mjs). With both false the code is removed.
//   2. Nothing of it is in the built site. This reads `dist/` (run
//      `bun run build` first, as the other build tests need) and fails on any
//      agent string.
//   3. No model key is in the tree or the build, and the code that holds one
//      is in another repository (circ-services), which the site cannot import.
import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkAgentInBuild } from '../scripts/check-agent-in-build.ts';
import { agentApiOrigin } from '../src/utils/agent-flag.mjs';

const SITE = resolve(import.meta.dir, '..');
const REPO = resolve(SITE, '..');
const DIST = resolve(SITE, 'dist');

function walk(dir: string, skip: (name: string) => boolean = () => false): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (skip(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path, skip) : [path];
  });
}
const tracked = () => execFileSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);

/** Any Anthropic credential: an API key, an OAuth token, an admin key. */
const KEY_SHAPED = /sk-ant-[A-Za-z0-9]{2,}-[A-Za-z0-9_-]{20,}/;

/** The one test the agent sits behind in the page script: development with a local service, or a build made for the hosted one, there behind the preview gate when the build has it. */
const BRANCH = "if ((import.meta.env.DEV && el.dataset.agentDev === 'true') || (__CIRC_AGENT_HOSTED__ && !!el.dataset.agentApi && (!__CIRC_AGENT_PREVIEW__ || agentPreviewed()))) {";

describe('the gate in the page', () => {
  const island = readFileSync(resolve(SITE, 'src/components/Playground.astro'), 'utf8');

  test('the dev flag needs a dev server and an address, both', () => {
    expect(island).toContain("const agentDev = import.meta.env.DEV && !!process.env.CIRC_AGENT_URL;");
  });

  test('the hosted flag is a build setting: unset it is null, and the constant the page tests is made from it', () => {
    expect(island).toContain('const agentApi = agentApiOrigin(process.env.CIRC_AGENT_API);');
    expect(island).toContain('data-agent-api={agentApi ?? undefined}');
    const config = readFileSync(resolve(SITE, 'astro.config.mjs'), 'utf8');
    expect(config).toContain('const agentHosted = agentApiOrigin(process.env.CIRC_AGENT_API) !== null;');
    expect(config).toContain('define: { __CIRC_AGENT_HOSTED__: JSON.stringify(agentHosted), __CIRC_AGENT_PREVIEW__: JSON.stringify(agentPreview) }');
    // The preview gate is a second build setting, and only of a build that has the agent.
    expect(config).toContain('const agentPreview = agentPreviewGate(process.env.CIRC_AGENT_PREVIEW) && agentHosted;');
    expect(island).toContain('const agentPreview = agentPreviewGate(process.env.CIRC_AGENT_PREVIEW) && agentApi !== null;');
    expect(island).toContain("data-agent-preview={agentPreview ? 'true' : undefined}");
    for (const unset of [undefined, null, '', '   ']) expect(agentApiOrigin(unset)).toBeNull();
  });

  test('the flag takes an origin over https, or http on this machine, and fails the build on anything else', () => {
    expect(agentApiOrigin('https://api.circ-lang.org')).toBe('https://api.circ-lang.org');
    expect(agentApiOrigin(' https://api.circ-lang.org/ ')).toBe('https://api.circ-lang.org');
    expect(agentApiOrigin('http://localhost:8787')).toBe('http://localhost:8787');
    expect(agentApiOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    for (const wrong of ['http://api.circ-lang.org', 'api.circ-lang.org', '1', 'true', 'https://api.circ-lang.org/v1', 'https://api.circ-lang.org?x=1', 'https://user:pw@api.circ-lang.org', 'javascript:alert(1)']) expect(() => agentApiOrigin(wrong)).toThrow('CIRC_AGENT_API must be');
  });

  test('the development globals are not set for the hosted service, and the hosted entry exposes none', () => {
    const start = island.indexOf('if (agentApi) {');
    // The other side is development's alone, and a build drops it.
    const orElse = island.indexOf('} else if (import.meta.env.DEV) {', start);
    expect(orElse).toBeGreaterThan(start);
    expect(start).toBeGreaterThan(0);
    expect(island.slice(start, orElse)).not.toContain('__circAgent');
    const entry = readFileSync(resolve(SITE, 'src/scripts/agent/entry.ts'), 'utf8');
    expect(entry).toContain("credentials: 'include', auth, expose: false });");
    // The module both builds share makes no sign-in of its own, and the hosted entry imports no stand-in.
    const shared = readFileSync(resolve(SITE, 'src/scripts/agent/dev-entry.ts'), 'utf8');
    expect(shared).not.toContain('createStandInAuth');
    expect(shared).toContain("import type { Auth } from './auth.ts';");
    expect(entry).not.toMatch(/from '\.\/auth\.ts'/);
  });

  test('every mention of the agent in the page script sits inside the branch', () => {
    const start = island.indexOf(BRANCH);
    const end = island.indexOf('agentInstallation = installPageApi(el, {');
    const script = island.slice(island.indexOf('<script>'));
    const offset = island.length - script.length;
    const uses = [...script.matchAll(/__circAgent\w*|agentHost|agentUrl|agentApi|installAgent|installHostedAgent/g)].map((match) => match.index + offset);
    expect(uses.length).toBeGreaterThan(3);
    for (const index of uses) expect(index > start && index < end).toBe(true);
  });

  test('the loop is loaded by a dynamic import for each kind of service, both inside the branch', () => {
    const start = island.indexOf(BRANCH);
    const end = island.indexOf('agentInstallation = installPageApi(el, {');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const dynamic = [...island.matchAll(/import\('[^']*scripts\/agent\/[^']*'\)/g)];
    expect(dynamic.map((match) => match[0])).toEqual(["import('../scripts/agent/entry.ts')", "import('../scripts/agent/dev-entry.ts')", "import('../scripts/agent/auth.ts')"]);
    for (const one of dynamic) {
      expect(one.index).toBeGreaterThan(start);
      expect(one.index).toBeLessThan(end);
    }
    // The branch closes before the registry is installed: nothing after it is conditional on DEV.
    const branch = island.slice(start, end);
    expect(branch.split('{').length).toBe(branch.split('}').length);
  });

  test('the page script imports nothing of the agent but the checkpoint restore and the preview key', () => {
    const imports = island.match(/^\s*import .* from '[^']*scripts\/agent\/[^']*';$/gm) ?? [];
    expect(imports.map((line) => line.trim())).toEqual(["import { restoreInto, type Checkpointed } from '../scripts/agent/checkpoint.ts';", "import { readPreview } from '../scripts/agent/preview.ts';"]);
    // The preview module is the key and one function: it imports nothing, so it brings nothing of the agent with it.
    expect(readFileSync(resolve(SITE, 'src/scripts/agent/preview.ts'), 'utf8')).not.toMatch(/^import /m);
  });
});

describe('the site cannot reach the key', () => {
  test('nothing under site/src imports the model SDK or the local service', () => {
    for (const path of walk(resolve(SITE, 'src'))) {
      if (!/\.(ts|mjs|js|astro)$/.test(path)) continue;
      const source = readFileSync(path, 'utf8');
      expect({ path, sdk: /from\s+['"]@anthropic-ai\//.test(source) }).toEqual({ path, sdk: false });
      expect({ path, service: /from\s+['"][^'"]*(tools\/agent|circ-services)\//.test(source) }).toEqual({ path, service: false });
      expect({ path, key: source.includes('ANTHROPIC_API_KEY') }).toEqual({ path, key: false });
    }
  });

  test('the site declares no model SDK', () => {
    const manifest = JSON.parse(readFileSync(resolve(SITE, 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) expect(name.startsWith('@anthropic-ai/')).toBe(false);
  });

  test('the service that holds the key is not in this repository', () => {
    // It lives in circ-services, which is private. Nothing here may bring it back.
    expect(existsSync(resolve(REPO, 'tools/agent'))).toBe(false);
    expect(tracked().filter((path) => /(^|\/)(turn-handler|model-call)\.ts$/.test(path))).toEqual([]);
  });
});

describe('no key in the tree', () => {
  test('the pattern catches a key and passes ordinary text', () => {
    expect(KEY_SHAPED.test(['sk', 'ant', 'api03', 'A'.repeat(40)].join('-'))).toBe(true);
    expect(KEY_SHAPED.test('set ANTHROPIC_API_KEY to your sk-ant-… key')).toBe(false);
  });

  test('no tracked file holds anything shaped like one', () => {
    const hits = tracked().filter((path) => {
      const full = resolve(REPO, path);
      if (!existsSync(full) || statSync(full).size > 8 * 1024 * 1024) return false;
      return KEY_SHAPED.test(readFileSync(full, 'latin1'));
    });
    expect(hits).toEqual([]);
  });

  test('no untracked file that git would add holds one either', () => {
    const untracked = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    const hits = untracked.filter((path) => { const full = resolve(REPO, path); return statSync(full).size < 8 * 1024 * 1024 && KEY_SHAPED.test(readFileSync(full, 'latin1')); });
    expect(hits).toEqual([]);
  });
});

describe('the built site', () => {
  /** Strings that exist only in agent code: the dev hook, the gate, the turn
   *  endpoint, and literals of the loop's modules that minifying keeps. */
  const AGENT_STRINGS = [
    '__circAgentHost',
    'pg-chat',
    'Chat (prototype)',
    'Revert anyway',
    'data-agent-dev',
    'data-agent-url',
    'data-agent-api',
    'data-agent-preview',
    'circ.agent.preview',
    'agentApi',
    'CIRC_AGENT_API',
    '__CIRC_AGENT_HOSTED__',
    'installHostedAgent',
    'DECLINED_BY_READER',
    'One tool round is left',
    'discardReaderChanges',
    'agentDev',
    'CIRC_AGENT_URL',
    '/v1/agent/turn',
    'ANTHROPIC_API_KEY',
    'Continue in a new chat',
    'hands work out of the page',
    'delete_files',
    'You are the assistant built into the circ playground',
    'api.anthropic.com',
    '@anthropic-ai',
  ];

  test.skipIf(!existsSync(DIST))('holds no agent string and nothing key-shaped', () => {
    const files = walk(DIST).filter((path) => /\.(html|js|mjs|css|json|txt|md|map|xml|svg)$/.test(path));
    expect(files.length).toBeGreaterThan(20);
    const hits: string[] = [];
    for (const path of files) {
      const text = readFileSync(path, 'latin1');
      for (const needle of AGENT_STRINGS) if (text.includes(needle)) hits.push(`${path.slice(DIST.length)}: ${needle}`);
      if (KEY_SHAPED.test(text)) hits.push(`${path.slice(DIST.length)}: key-shaped`);
    }
    expect(hits).toEqual([]);
  });

  test.skipIf(!existsSync(DIST))('the playground page was built without the dev flag', () => {
    const page = readFileSync(resolve(DIST, 'playground/index.html'), 'utf8');
    expect(page).toContain('data-libcirc-wasm');
    expect(page).not.toContain('agent-dev');
    // No agent, so no Terms and no Privacy policy: neither page, and no word of where they would be.
    // The check the deploy runs agrees, and would refuse this build had the variable been set.
    expect(checkAgentInBuild(DIST, undefined)).toEqual({ asked: null, preview: false, problems: [] });
    expect(checkAgentInBuild(DIST, '')).toEqual({ asked: null, preview: false, problems: [] });
    // The preview variable alone asks for nothing: there is no agent to hide.
    expect(checkAgentInBuild(DIST, undefined, '1')).toEqual({ asked: null, preview: false, problems: [] });
    expect(checkAgentInBuild(DIST, 'https://api.circ-lang.org').problems).toHaveLength(3);
    expect(existsSync(resolve(DIST, 'terms'))).toBe(false);
    expect(existsSync(resolve(DIST, 'privacy'))).toBe(false);
    expect(page).not.toContain('data-legal');
  });
});

describe('the deploy workflow', () => {
  const workflow = readFileSync(resolve(REPO, '.github/workflows/deploy-site.yml'), 'utf8');

  test('takes the agent’s address from a repository variable, and from nowhere else', () => {
    expect(workflow.match(/CIRC_AGENT_API: \$\{\{ vars\.CIRC_AGENT_API \}\}/g)).toHaveLength(2);
    // And the preview gate from a second one, given to the build and to the check alike.
    expect(workflow.match(/CIRC_AGENT_PREVIEW: \$\{\{ vars\.CIRC_AGENT_PREVIEW \}\}/g)).toHaveLength(2);
    expect(workflow).not.toMatch(/CIRC_AGENT_PREVIEW: *['"]?[0-9a-z]/);
    // No address written into the workflow, and no secret: emptying the variable is the off switch.
    expect(workflow).not.toMatch(/CIRC_AGENT_API: *['"]?https?:/);
    expect(workflow).not.toContain('secrets.CIRC_AGENT');
    expect(workflow).not.toContain('CIRC_AGENT_URL');
  });

  test('checks the build before it is uploaded, and is still started by hand only', () => {
    const at = (text: string) => { const index = workflow.indexOf(text); expect([text, index >= 0]).toEqual([text, true]); return index; };
    expect(at('run: bun run build')).toBeLessThan(at('run: bun run agent-in-build'));
    expect(at('run: bun run agent-in-build')).toBeLessThan(at('actions/upload-pages-artifact'));
    expect(workflow).toMatch(/^on:\n  workflow_dispatch:\n\npermissions:/m);
    expect(JSON.parse(readFileSync(resolve(SITE, 'package.json'), 'utf8')).scripts['agent-in-build']).toBe('bun run scripts/check-agent-in-build.ts');
  });
});

describe('a build made for the hosted service', () => {
  // Built here, into a folder of its own, with the flag set: about three seconds.
  // Side by side in the site's folder: a page of the build finds the repository by how deep the folder is.
  const out = resolve(SITE, '.hosted-check');
  const gated = resolve(SITE, '.hosted-check-preview');
  const builds = new Map<string, { ok: boolean; log: string }>();
  /** Builds once into `into`, as a deploy does, with the agent's address and, for the preview build, the second variable. */
  const buildInto = (into: string, preview?: string) => {
    const done = builds.get(into);
    if (done) return done;
    rmSync(into, { recursive: true, force: true });
    // As a deploy builds it: `bun test` sets NODE_ENV to test, under which Vite keeps the development branches.
    const env: Record<string, string | undefined> = Object.assign({}, process.env, { CIRC_AGENT_API: 'https://api.circ-lang.org', NODE_ENV: 'production' });
    delete env.CIRC_AGENT_URL;
    if (preview === undefined) delete env.CIRC_AGENT_PREVIEW; else env.CIRC_AGENT_PREVIEW = preview;
    const run = spawnSync('bunx', ['--bun', 'astro', 'build', '--outDir', into], { cwd: SITE, env: env as NodeJS.ProcessEnv, encoding: 'utf8' });
    const result = { ok: run.status === 0, log: `${run.stdout}${run.stderr}`.slice(-2000) };
    builds.set(into, result);
    return result;
  };
  const build = () => buildInto(out);
  const code = (dir: string) => walk(resolve(dir, '_astro')).filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8')).join('\n');
  const scripts = () => walk(resolve(out, '_astro')).filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8')).join('\n');

  test('holds the agent, sends the cookie, and names the service', () => {
    expect(build()).toMatchObject({ ok: true });
    const page = readFileSync(resolve(out, 'playground/index.html'), 'utf8');
    expect(page).toContain('data-agent-api="https://api.circ-lang.org"');
    expect(page).not.toContain('data-agent-dev');
    const code = scripts();
    expect(code).toContain('/v1/agent/turn');
    expect(code).toContain('credentials:"include"');
    // The real sign-in, by its return word; and nothing of a choice about message text.
    expect(code).toContain('signin');
    for (const gone of ['circ.agent.sign-in', 'traceText', 'Share my message']) expect(code).not.toContain(gone);
    // The Terms and the Privacy policy are pages of this build, with their version, and the playground says where they are.
    for (const slug of ['terms', 'privacy']) {
      const legal = readFileSync(resolve(out, slug, 'index.html'), 'utf8');
      expect(legal).toContain(`data-legal="${slug}"`);
      expect(legal).toMatch(/Version \d{4}-\d{2}</);
    }
    // The check the deploy runs: this build is right for the variable it was made with, and wrong for none or another.
    expect(checkAgentInBuild(out, 'https://api.circ-lang.org')).toEqual({ asked: 'https://api.circ-lang.org', preview: false, problems: [] });
    // It has no preview gate, so it shows the agent to everyone, and the check refuses it for a deploy that asked for the gate.
    expect(page).not.toContain('data-agent-preview');
    expect(code).not.toContain('circ.agent.preview');
    expect(checkAgentInBuild(out, 'https://api.circ-lang.org', '1').problems).toEqual(['CIRC_AGENT_PREVIEW is set, and the build has no preview gate: it would show the agent to everyone.']);
    expect(checkAgentInBuild(out, undefined).problems).toHaveLength(4);
    expect(checkAgentInBuild(out, 'https://api.example.org').problems).toEqual(['CIRC_AGENT_API is https://api.example.org, and the playground names https://api.circ-lang.org.']);
    expect(() => checkAgentInBuild(out, 'api.circ-lang.org/v1')).toThrow();
    expect(page).toMatch(/data-legal-terms="[^"]*\/terms"/);
    expect(page).toMatch(/data-legal-privacy="[^"]*\/privacy"/);
  }, 120_000);

  test('holds no stand-in sign-in, no development global and no prototype badge', () => {
    expect(build()).toMatchObject({ ok: true });
    const everything = `${scripts()}\n${walk(out).filter((path) => path.endsWith('.html')).map((path) => readFileSync(path, 'utf8')).join('\n')}`;
    for (const absent of ['circ.agent.auth.stand-in', 'This is a stand-in', 'Ada L.', 'ada@example.org', '__circAgent', '__circAgentHost', '"prototype"', 'Chat (prototype)']) expect({ absent, found: everything.includes(absent) }).toEqual({ absent, found: false });
    expect(KEY_SHAPED.test(everything)).toBe(false);
    rmSync(out, { recursive: true, force: true });
  }, 120_000);

  test('with the preview variable, the same build holds the gate, and the check matches both variables', () => {
    expect(buildInto(gated, '1')).toMatchObject({ ok: true });
    const page = readFileSync(resolve(gated, 'playground/index.html'), 'utf8');
    // The agent is all there, and the page says it is gated.
    expect(page).toContain('data-agent-api="https://api.circ-lang.org"');
    expect(page).toContain('data-agent-preview="true"');
    const gatedCode = code(gated);
    expect(gatedCode).toContain('/v1/agent/turn');
    expect(gatedCode).toContain('circ.agent.preview');
    // The key is tested in the page's own chunk, before the agent's chunk is asked for: the chunk that names the key does not hold the loop.
    const chunks = walk(resolve(gated, '_astro')).filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8'));
    const withKey = chunks.filter((text) => text.includes('circ.agent.preview'));
    expect(withKey).toHaveLength(1);
    expect(withKey[0]).not.toContain('/v1/agent/turn');
    // The check the deploy runs: right for both variables, wrong for a launch that still hides it, wrong for no agent.
    expect(checkAgentInBuild(gated, 'https://api.circ-lang.org', '1')).toEqual({ asked: 'https://api.circ-lang.org', preview: true, problems: [] });
    expect(checkAgentInBuild(gated, 'https://api.circ-lang.org').problems).toEqual(['CIRC_AGENT_PREVIEW is not set, and the build has the preview gate: it would hide the agent.']);
    expect(checkAgentInBuild(gated, undefined, '1').problems).toContain('CIRC_AGENT_API is not set, and the build has the preview gate.');
    expect(() => checkAgentInBuild(gated, 'https://api.circ-lang.org', 'true')).toThrow('CIRC_AGENT_PREVIEW must be 1 or unset');
    rmSync(gated, { recursive: true, force: true });
  }, 120_000);

  test('the development build keeps all three', () => {
    const panel = readFileSync(resolve(SITE, 'src/scripts/agent/panel.ts'), 'utf8');
    expect(panel).toContain("const badge = agent.badge ? make('span', '', agent.badge) : null;");
    expect(panel).not.toContain("'prototype'");
    const island = readFileSync(resolve(SITE, 'src/components/Playground.astro'), 'utf8');
    const dev = island.slice(island.indexOf('} else if (import.meta.env.DEV) {'), island.indexOf('agentInstallation = installPageApi(el, {'));
    expect(dev).toContain('__circAgentHost');
    expect(dev).toContain("auth: createStandInAuth({ storage }), badge: 'prototype' });");
  });
});
