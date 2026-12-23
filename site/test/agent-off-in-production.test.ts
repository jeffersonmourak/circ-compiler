// The embedded agent is a private prototype. Three things keep it out of what
// ships, and each is held here:
//
//   1. The page only ever reaches agent code behind `import.meta.env.DEV`,
//      which the production build replaces with `false` and removes.
//   2. Nothing of it is in the built site. This reads `dist/` (run
//      `bun run build` first, as the other build tests need) and fails on any
//      agent string.
//   3. No model key is in the tree or the build, and the site cannot import
//      the code that holds one.
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

describe('the gate in the page', () => {
  const island = readFileSync(resolve(SITE, 'src/components/Playground.astro'), 'utf8');

  test('the dev flag needs a dev server and an address, both', () => {
    expect(island).toContain("const agentDev = import.meta.env.DEV && !!process.env.CIRC_AGENT_URL;");
  });

  test('every mention of the agent in the page script sits inside the DEV branch', () => {
    const start = island.indexOf("if (import.meta.env.DEV && el.dataset.agentDev === 'true') {");
    const end = island.indexOf('agentInstallation = installPageApi(el, {');
    const script = island.slice(island.indexOf('<script>'));
    const offset = island.length - script.length;
    const uses = [...script.matchAll(/__circAgent\w*|agentHost|agentUrl|installAgent/g)].map((match) => match.index + offset);
    expect(uses.length).toBeGreaterThan(3);
    for (const index of uses) expect(index > start && index < end).toBe(true);
  });

  test('the loop is loaded by one dynamic import, inside the DEV branch', () => {
    const start = island.indexOf("if (import.meta.env.DEV && el.dataset.agentDev === 'true') {");
    const end = island.indexOf('agentInstallation = installPageApi(el, {');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const dynamic = [...island.matchAll(/import\('[^']*scripts\/agent\/[^']*'\)/g)];
    expect(dynamic.map((match) => match[0])).toEqual(["import('../scripts/agent/dev-entry.ts')"]);
    expect(dynamic[0].index).toBeGreaterThan(start);
    expect(dynamic[0].index).toBeLessThan(end);
    // The branch closes before the registry is installed: nothing after it is conditional on DEV.
    const branch = island.slice(start, end);
    expect(branch.split('{').length).toBe(branch.split('}').length);
  });

  test('the page script imports nothing of the agent but the checkpoint restore', () => {
    const imports = island.match(/^\s*import .* from '[^']*scripts\/agent\/[^']*';$/gm) ?? [];
    expect(imports.map((line) => line.trim())).toEqual(["import { restoreInto, type Checkpointed } from '../scripts/agent/checkpoint.ts';"]);
  });
});

describe('the site cannot reach the key', () => {
  test('nothing under site/src imports the model SDK or the local service', () => {
    for (const path of walk(resolve(SITE, 'src'))) {
      if (!/\.(ts|mjs|js|astro)$/.test(path)) continue;
      const source = readFileSync(path, 'utf8');
      expect({ path, sdk: /from\s+['"]@anthropic-ai\//.test(source) }).toEqual({ path, sdk: false });
      expect({ path, service: /from\s+['"][^'"]*tools\/agent\//.test(source) }).toEqual({ path, service: false });
      expect({ path, key: source.includes('ANTHROPIC_API_KEY') }).toEqual({ path, key: false });
    }
  });

  test('the site declares no model SDK', () => {
    const manifest = JSON.parse(readFileSync(resolve(SITE, 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) expect(name.startsWith('@anthropic-ai/')).toBe(false);
  });

  test('the local service reads its key from the environment and binds to loopback only', () => {
    const server = readFileSync(resolve(REPO, 'tools/agent/server.ts'), 'utf8');
    // One file constructs the client, with no arguments: the SDK finds the key itself.
    const call = readFileSync(resolve(REPO, 'tools/agent/model-call.ts'), 'utf8');
    expect(call).toContain('new Anthropic()');
    for (const path of walk(resolve(REPO, 'tools/agent'), (name) => name === 'node_modules' || name === '.runs')) {
      if (!/\.(ts|mjs)$/.test(path)) continue;
      const source = readFileSync(path, 'utf8');
      expect({ path, passesKey: /apiKey\s*:|authToken\s*:/.test(source) }).toEqual({ path, passesKey: false });
      if (!path.endsWith('model-call.ts')) expect({ path, constructs: source.includes('new Anthropic(') }).toEqual({ path, constructs: false });
    }
    expect(server).toContain("hostname: '127.0.0.1'");
    expect(server).not.toContain('0.0.0.0');
  });

  test('a key file under tools/agent would be ignored by git', () => {
    for (const name of ['.env', '.env.local', '.runs/turns.jsonl']) {
      const out = execFileSync('git', ['check-ignore', '-q', `tools/agent/${name}`], { cwd: REPO, stdio: 'pipe' });
      expect(out.length).toBe(0);
    }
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
  });
});
