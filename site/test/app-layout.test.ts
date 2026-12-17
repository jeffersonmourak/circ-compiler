// Build-free guards on the app layout. Two things can go wrong silently here
// and neither shows up in a build: another page opting into `layout="app"` and
// losing its article column, or an app-layout rule reaching `.lc-mount`, which
// is shared with LiveCanvas.astro on / and /gallery.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SITE = resolve(import.meta.dir, '..');
const read = (...parts: string[]) => readFileSync(resolve(SITE, ...parts), 'utf8');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** CSS with `/* … *\/` comments removed, so a selector mentioned in prose does
 *  not count as a rule. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Every selector text in the stylesheet: whatever precedes each `{`. */
function selectorsOf(css: string): string[] {
  const out: string[] = [];
  const body = stripComments(css);
  const re = /([^{}]+)\{/g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const selector = m[1].trim();
    // Skip at-rule preludes (@media, @font-face, …) and empty matches.
    if (!selector || selector.startsWith('@')) continue;
    out.push(selector.replace(/\s+/g, ' '));
  }
  return out;
}

describe('app layout', () => {
  const base = read('src', 'layouts', 'Base.astro');
  const css = read('src', 'styles', 'global.css');

  test('Base declares the layout prop and defaults it to the default layout', () => {
    expect(base).toMatch(/layout\?:\s*['"]default['"]\s*\|\s*['"]app['"]/);
    expect(base).toMatch(/layout\s*=\s*['"]default['"],/);
    // `data-layout` is stamped only for 'app', so every other page's <body> is
    // byte-identical to what it was before the prop existed.
    expect(base).toMatch(/data-layout=\{layout === ['"]app['"] \? ['"]app['"] : undefined\}/);
  });

  test('only the playground opts in', () => {
    const pages = walk(resolve(SITE, 'src', 'pages')).filter((f) => /\.(astro|md)$/.test(f));
    const optIn = pages.filter((f) => readFileSync(f, 'utf8').includes('layout="app"'));
    expect(optIn.map((f) => f.split('/').pop())).toEqual(['playground.astro']);
  });

  test('the landing page rules stay in their scope', () => {
    const home = selectorsOf(css).filter(selector => selector.includes('.home-'));
    expect(home.length).toBeGreaterThan(30);
    for (const selector of home) {
      for (const branch of selector.split(',')) expect(branch.trim()).toStartWith('.home-');
      expect(selector).not.toContain('data-layout');
      if (selector.includes('.lc-mount')) expect(selector).toMatch(/data-circ-(fit|thumbnail)/);
    }
  });

  test('only LiveCanvas variants restyle .lc-mount', () => {
    // The frozen set. `.lc-mount` is LiveCanvas.astro's shared mount, so only
    // an explicit component variant may add to its base and mobile rules.
    const frozen = [
      '.lc-mount',
      '.lc-mount canvas',
      '.lc-launch[hidden], .lc-mount[hidden], .lc-error[hidden]',
      ".lc[data-circ-fit='parent'] .lc-mount",
      ".lc[data-circ-fit='parent'] .lc-mount[hidden]",
      ".lc[data-circ-fit='parent'] .lc-mount canvas",
      '.lc[data-circ-thumbnail] .lc-mount, .lc[data-circ-thumbnail] .lc-launch',
      '.lc[data-circ-thumbnail] .lc-mount canvas',
      '.lc[data-circ-thumbnail] .lc-mount[hidden], .lc[data-circ-thumbnail] .lc-launch[hidden]',
      // The gallery's two placements: a card's drawing, scaled to its box, and
      // the expanded card's live circuit.
      '.gal-thumb .lc[data-circ-thumbnail] .lc-mount, .gal-thumb .lc[data-circ-thumbnail] .lc-launch',
      '.gal-thumb .lc[data-circ-thumbnail] .lc-mount canvas',
      '.gal-x-live .lc-mount',
      '.gal-x-live .lc-mount canvas',
    ];
    const mentioning = selectorsOf(css).filter((s) => s.includes('.lc-mount'));
    expect([...new Set(mentioning)].sort()).toEqual([...new Set(frozen)].sort());
    // And no app-layout rule reaches it, whatever else changes.
    for (const selector of mentioning) expect(selector).not.toContain('data-layout');
  });

  test('a canvas keeps its proportion everywhere, and the workbench scrolls instead of shrinking', () => {
    // The renderer writes width and height inline; a stylesheet height only
    // wins with !important. Without it a wide circuit in a narrow pane keeps
    // its full height at a shrunken width.
    const gallery = /\.lc-mount canvas \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(gallery).toMatch(/height:\s*auto\s*!important/);
    expect(gallery).toMatch(/max-width:\s*100%/);
    // The bench's mount fills the Live view's inset and the renderer sizes
    // the canvas to it, so the canvas takes no shrink and no margin.
    const mount = /\.pg-sim-mount \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(mount).toMatch(/display:\s*block/);
    expect(mount).toMatch(/overflow:\s*hidden/);
    const canvas = /\.pg-sim-mount canvas \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(canvas).toMatch(/max-width:\s*none/);
    expect(canvas).not.toMatch(/margin-inline/);
    // …and the Schematic and Truth panels are the scroll containers.
    expect(/\.pg-view-panel \{[^}]*overflow:\s*auto/.test(css)).toBe(true);
  });

  test('the app layout is always scoped to the attribute', () => {
    const appRules = selectorsOf(css).filter((s) => s.includes("data-layout='app'"));
    expect(appRules.length).toBeGreaterThan(5);
    // Scoping is what keeps /tour and /gallery — and Phase 7's LiveEditor —
    // out of every rule in the block.
    for (const selector of appRules) {
      expect(selector.startsWith("[data-layout='app']")).toBe(true);
    }
  });

  test('the app shell hands its height down to the workbench', () => {
    const css = read('src', 'styles', 'global.css');
    // Comments are stripped first: this rule's own comment explains the trap by
    // naming `grid-template-rows`, and an assertion that reads prose as if it
    // were a declaration is the same trap one level up.
    const declarations = (from: string) => {
      const body = css.slice(css.indexOf(from) + from.length);
      return body.slice(0, body.indexOf('}')).replace(/\/\*[\s\S]*?\*\//g, '');
    };
    // The chain that carries viewport height down to the editor. Each link
    // must be able to shrink, and the next one must claim the leftover.
    //
    // Both containers used to declare a fixed `grid-template-rows`, and both
    // broke when the page turned out to have a different number of children
    // than tracks. `island-smoke` checks tracks against the rendered DOM,
    // which is the real invariant; this is the build-free half of it, and it
    // runs in every slice rather than only after `bun --bun run build`.
    for (const [container, fills] of [['main', '.pg'], ['.pg', '.pg-body']] as const) {
      const block = declarations(`[data-layout='app'] ${container} {`);
      expect(block).toContain('min-height: 0');
      const child = declarations(`[data-layout='app'] ${fills} {`);
      expect(child).toContain('min-height: 0');
      // A flex column hands the leftover to the child that claims it; a grid
      // hands each child a track, and `island-smoke` counts the tracks against
      // the rendered children.
      if (block.includes('grid-template-rows')) expect(block).toContain('display: grid');
      else expect(child).toContain('flex: 1');
    }
  });

  test('Base renders the site chrome for the default layout only', () => {
    // The app page brings its own chrome (the bench nav and status line), so
    // the site nav and footer would be a second wordmark and a second row of
    // links above and below it. Every other page keeps both.
    expect(base).toMatch(/\{layout !== ['"]app['"] && <Nav \/>\}/);
    expect(base).toMatch(/\{layout !== ['"]app['"] && <Footer \/>\}/);
    const block = stripComments(css).slice(stripComments(css).indexOf("[data-layout='app'] {"));
    const rows = block.slice(0, block.indexOf('}'));
    // One viewport row, fallback first, for the same reason as the height.
    const vh = rows.indexOf('grid-template-rows: 100vh');
    const dvh = rows.indexOf('grid-template-rows: 100dvh');
    expect(vh).toBeGreaterThanOrEqual(0);
    expect(dvh).toBeGreaterThan(vh);
    const main = block.slice(block.indexOf("[data-layout='app'] main {"));
    expect(main.slice(0, main.indexOf('}'))).toContain('padding: 0;');
    // And nothing in the app block styles chrome that is no longer rendered.
    for (const selector of selectorsOf(css).filter((s) => s.includes("data-layout='app'"))) {
      expect(selector).not.toContain('.site-footer');
      expect(selector).not.toContain('.site-nav');
    }
  });

  test('the frame is the bench rows', () => {
    const block = stripComments(css).slice(stripComments(css).indexOf("[data-layout='app'] .pg {"));
    const pg = block.slice(0, block.indexOf('}'));
    expect(pg).toContain('grid-template-rows: 48px minmax(0, 1fr) var(--pg-term-h, 36px) 24px');
    expect(pg).toContain('min-height: 0');
    const bodyAt = block.indexOf("[data-layout='app'] .pg-body {");
    const body = block.slice(bodyAt, block.indexOf('}', bodyAt));
    expect(body).toContain('min-height: 0');
    expect(body).toContain('grid-template-columns: 64px auto var(--pg-source-w, 480px) 1px minmax(0, 1fr) 1px var(--pg-bench-w, 288px)');
  });

  test('the viewport lock has a 100vh fallback before 100dvh', () => {
    const block = stripComments(css).slice(stripComments(css).indexOf("[data-layout='app'] {"));
    const vh = block.indexOf('height: 100vh');
    const dvh = block.indexOf('height: 100dvh');
    expect(vh).toBeGreaterThanOrEqual(0);
    expect(dvh).toBeGreaterThan(vh);
  });

  test('--danger is defined in both token blocks', () => {
    const light = css.slice(css.indexOf(':root {'), css.indexOf('[data-theme="dark"] {'));
    const dark = css.slice(css.indexOf('[data-theme="dark"] {'));
    expect(light).toContain('--danger:');
    expect(dark).toContain('--danger:');
  });
});
