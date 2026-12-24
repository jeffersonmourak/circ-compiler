// Runs the REAL built playground island against the REAL built HTML in a
// headless DOM.
//
// This exists because two gates could not see island scripts at all: `bun test`
// cannot import an `.astro` file, and the build strips types without resolving
// names. An undefined identifier in the island therefore shipped green once,
// and only a browser found it. This catches that class in the suite.
//
// It needs `dist/`, so it skips when there has been no build. Run
// `bun --bun run build` first; the standing gate order already does.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { decodeShare, decodeShareImages, decodeShareUi, readHash, webStreamsCodec } from '../src/utils/share-link.ts';
import { MAX_SOURCE_BYTES, STORE_KEY, buildCatalogue, defaultEnvelope } from '../src/utils/playground-store.ts';
import { examples } from '../src/content/examples.ts';
import { tour } from '../src/content/tour.ts';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import type { SimSession } from '../src/scripts/sim-session.ts';
import type { LibcircClient, LibcircVersion, WorkerReply } from '../src/scripts/libcirc-client.ts';
import type { OperationStore } from '../src/scripts/playground-operations.ts';
import { callOp, callVersion, instantiateLibcirc } from '../src/scripts/libcirc-abi.ts';
import { toSource, type FileTabsState } from '../src/scripts/file-tabs.ts';

const SITE = resolve(import.meta.dir, '..');
const DIST = resolve(SITE, 'dist');
const hasBuild = existsSync(resolve(DIST, 'playground', 'index.html'));

/** Errors this harness provokes by not being a browser. */
const HARNESS_ONLY = [
  /ModuleNotFound resolving .*libcirc\.worker/, // no worker outside a browser
  /Window is not defined/, // the editor's own measure pass reaches a real Window
];

let restore: (() => void) | null = null;
/** The playground's window, kept so a later test can drive its DOM: the island
 *  module is imported once per process and cannot be mounted twice. */
let lastWindow: Window | null = null;

/**
 * Re-point the globals at an already-built window, run `fn`, put them back.
 *
 * A test that only reads the document does not need this, but one that DRIVES
 * it does: the island allocates through the global `document`, and `afterEach`
 * has already restored that by the time a later test runs. Without this, a
 * click handler that calls `document.createElement` throws inside the event
 * dispatch, where nothing surfaces it — the assertion just sees a DOM that
 * did not change, which reads as a product bug rather than a harness one.
 */
function drive<T>(fn: (doc: Window['document']) => T): T {
  if (!lastWindow) throw new Error('no window: the mounting test must run first');
  const undo = installGlobals(lastWindow);
  try {
    return fn(lastWindow.document);
  } finally {
    undo();
  }
}

/** `drive` for a handler that keeps working after the click returns — a
 *  share that awaits an encode and a clipboard write. The globals stay
 *  installed until `fn`'s promise settles, not just until it returns. */
async function driveAsync<T>(fn: (doc: Window['document']) => Promise<T>): Promise<T> {
  if (!lastWindow) throw new Error('no window: the mounting test must run first');
  const undo = installGlobals(lastWindow);
  try {
    return await fn(lastWindow.document);
  } finally {
    undo();
  }
}

/**
 * A recording stand-in for `IntersectionObserver`, which happy-dom does not
 * implement.
 *
 * It has to be a GLOBAL before the island chunk is imported, because the
 * script wires its observer at import time — so a test cannot install it
 * afterwards and see anything.
 */
export class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  observed: unknown[] = [];
  unobserved: unknown[] = [];
  constructor(public readonly callback: (entries: unknown[]) => void, public readonly options?: unknown) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: unknown) { this.observed.push(el); }
  unobserve(el: unknown) { this.unobserved.push(el); }
  disconnect() {}
  /** Report the given elements as on screen, the way a scroll would. */
  intersect(...els: unknown[]) {
    this.callback(els.map((target) => ({ target, isIntersecting: true })));
  }
}

function installGlobals(window: Window): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved: [string, unknown][] = [];
  saved.push(['IntersectionObserver', g.IntersectionObserver]);
  g.IntersectionObserver = FakeIntersectionObserver;
  const keys = [
    'document', 'window', 'location', 'history', 'navigator', 'matchMedia',
    'requestAnimationFrame', 'ResizeObserver', 'MutationObserver', 'HTMLElement',
    'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLAnchorElement',
    'HTMLButtonElement', 'Node', 'Element', 'Event', 'CustomEvent', 'KeyboardEvent',
    'MouseEvent', 'InputEvent', 'FocusEvent', 'localStorage',
    'getComputedStyle', 'DOMException', 'CSS',
  ];
  for (const k of keys) {
    const v = (window as unknown as Record<string, unknown>)[k];
    if (v === undefined) continue;
    saved.push([k, g[k]]);
    g[k] = v;
  }
  saved.push(['window', g.window]);
  g.window = window;
  saved.push(['requestIdleCallback', g.requestIdleCallback]);
  g.requestIdleCallback = (fn: () => void) => setTimeout(fn, 0);

  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  };
}

function installDom(html: string) {
  const window = new Window({ url: 'http://localhost/playground' });
  // The chunk is imported by hand below, so the page's own <script src> tags
  // are stripped rather than fetched over a network that is not there.
  window.document.write(html.replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
  restore = installGlobals(window);
  return window;
}

afterEach(() => {
  restore?.();
  restore = null;
});

/** A module is imported once per process, so each page's island is run once
 *  and every assertion about it lives in that one test. */
async function runIsland(page: string, chunkPrefix: string, seed?: Record<string, unknown>) {
  const html = readFileSync(resolve(DIST, page, 'index.html'), 'utf8');
  const window = installDom(html);
  // An envelope the island finds at boot, the way a returning reader's
  // browser holds one. Written before the chunk runs, since the store is
  // read once, in `init`.
  if (seed) (window as unknown as { localStorage: Storage }).localStorage.setItem(STORE_KEY, JSON.stringify(seed));
  const errors: string[] = [];
  (window as unknown as { addEventListener(t: string, f: (e: { message: string }) => void): void })
    .addEventListener('error', (e) => errors.push(e.message));

  if (page === 'playground') lastWindow = window;
  const chunk = readdirSync(resolve(DIST, '_astro')).find((f) => f.startsWith(chunkPrefix));
  if (!chunk) throw new Error(`no ${chunkPrefix} chunk in dist/_astro`);
  // The throw this guards against is the whole point: an undefined identifier
  // in an island fails right here rather than in someone's browser.
  await import(resolve(DIST, '_astro', chunk));
  await new Promise((r) => setTimeout(r, 300));

  const real = errors.filter((m) => !HARNESS_ONLY.some((re) => re.test(m)));
  return { doc: window.document, errors: real };
}

describe.skipIf(!hasBuild)('the built islands run', () => {
  test('the playground mounts its editor, tabs and workbench', async () => {
    const initialWindow = new Window();
    initialWindow.document.write(readFileSync(resolve(DIST, 'playground', 'index.html'), 'utf8'));
    expect(initialWindow.document.querySelector('.pg-agent-activity')?.textContent).toBe('Agent tools ready · no requests yet');
    expect(initialWindow.document.querySelector('.pg-view-tab[aria-selected="true"]')?.getAttribute('data-view')).toBe('live');
    expect(initialWindow.document.querySelector('[data-view-panel="live"]')?.hasAttribute('hidden')).toBe(false);
    initialWindow.close();
    // Restored onto the Live view, as a reader who left the page there comes
    // back to it. This is the boot path that once reached the simulator's
    // record before it was declared ("Cannot access 'sim' before
    // initialization"), and it aborted the rest of the boot with it.
    const { doc, errors } = await runIsland('playground', 'Playground.astro', { ...defaultEnvelope(), activeId: buildCatalogue(examples, tour)[0].id, view: 'live', dataOpen: true });
    expect(errors).toEqual([]);
    const agentApi = (globalThis as unknown as { circPlayground?: {
      listTools(): Promise<unknown>;
      callTool(name: string, input: unknown): Promise<unknown>;
    } }).circPlayground;
    expect(agentApi).toBeDefined();
    const agentCatalogue = await agentApi!.listTools() as { ok: boolean; data?: { tools: { name: string }[] } };
    expect(agentCatalogue.ok).toBe(true);
    expect(agentCatalogue.data?.tools.map((tool) => tool.name)).toEqual([
      'circ_get_status',
      'circ_list_projects',
      'circ_read_project',
      'circ_read_file',
        'circ_wait_for_operation',
        'circ_create_project',
        'circ_open_project',
        'circ_update_project',
        'circ_select_entry',
        'circ_set_compile_settings',
        'circ_compile',
        'circ_get_diagnostics',
        'circ_get_simulation',
        'circ_prepare_simulation',
        'circ_drive',
        'circ_reset',
        'circ_read_memory',
        'circ_update_memory',
        'circ_set_memory_preload',
        'circ_run_verification',
        'circ_get_verification',
        'circ_request_schematic',
        'circ_get_schematic',
        'circ_get_topology',
        'circ_request_truth_table',
        'circ_get_truth_table',
        'circ_set_workbench_settings',
        'circ_set_module_face',
        'circ_set_view',
        'circ_highlight',
        'circ_export_source',
        'circ_create_share_link',
        'circ_download_artifact',
        'circ_download_memory',
        'circ_get_transcript',
        'circ_help',
    ]);
    const agentStatus = await agentApi!.callTool('circ_get_status', {}) as {
      ok: boolean;
      data?: {
        project: { name: string; entryFile: string; fileCount: number } | null;
        provenance: { tracking: string };
        workspaceRevision?: string;
        configuration?: { presentationRevision: string };
      };
    };
    expect(agentStatus.ok).toBe(true);
    expect(agentStatus.data?.project?.name).toBe((doc.querySelector('.pg-crumb-name')?.textContent ?? '').trim());
    expect(agentStatus.data?.project?.entryFile).toBe(doc.querySelector('.pg-files [aria-selected="true"] .pg-file-name')?.textContent?.trim() ?? '');
    expect(agentStatus.data?.project?.fileCount).toBe(doc.querySelectorAll('.pg-files .pg-file').length);
    expect(agentStatus.data?.provenance.tracking).toBe('tracked');
    expect(agentStatus.data?.workspaceRevision).toMatch(/^.+:workspace:\d+$/);
    const agentView = await agentApi!.callTool('circ_set_view', {
      expectedPresentationRevision: agentStatus.data?.configuration?.presentationRevision,
      view: 'live',
      dataOpen: true,
    }) as { ok: boolean; data?: { operationIds: Record<string, string> } };
    expect(agentView.ok).toBe(true);
    for (const id of Object.values(agentView.data?.operationIds ?? {})) expect(typeof id).toBe('string');
    expect(doc.querySelector('.pg-data-card')?.hasAttribute('hidden')).toBe(false);
    // The agent's Share link records the open panels as the button's does:
    // Data is open on the Live tab here, and closed again below.
    const shareTarget = (await agentApi!.callTool('circ_get_status', {}) as { data: Record<string, any> }).data;
    const shareInput = { projectId: shareTarget.currentTarget.projectId, expectedSourceRevision: shareTarget.currentTarget.sourceRevision, expectedTargetEpoch: shareTarget.currentTarget.targetEpoch };
    const agentShare = await agentApi!.callTool('circ_create_share_link', shareInput) as { ok: boolean; data: { url: string; payloadChars: number; contents: string[] } };
    expect(agentShare.ok).toBe(true);
    const agentTail = agentShare.data.url.match(/&ui=(live,data,(?:hex|bin|dec))$/)![1];
    expect(agentShare.data.contents).toEqual(['combined marker source', 'open panels']);
    expect(agentShare.data.payloadChars).toBe(readHash(new URL(agentShare.data.url).hash).src!.payload.length + agentTail.length);
    (doc.querySelector('.pg-data-btn') as unknown as HTMLElement).click();
    const bareShare = await agentApi!.callTool('circ_create_share_link', shareInput) as typeof agentShare;
    expect(bareShare.data.url).toBe(agentShare.data.url.slice(0, -`&ui=${agentTail}`.length));
    expect(bareShare.data.contents).toEqual(['combined marker source']);
    expect(doc.querySelector('.pg-view-tab[data-view="live"]')?.getAttribute('aria-selected')).toBe('true');
    expect(doc.querySelector('[data-view-panel="live"]')?.hasAttribute('hidden')).toBe(false);
    // Select Schematic explicitly for the rest of this walk.
    (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as { click(): void }).click();


    // The editor took over from the fallback.
    expect(doc.querySelectorAll('.cm-editor')).toHaveLength(1);
    expect(doc.querySelector('#pg-editor')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('#pg-source')).toBeNull();
    expect(doc.querySelector('.cm-content')?.textContent?.length ?? 0).toBeGreaterThan(0);

    // The workspace is a tree, and the server-rendered fallback list is gone.
    const catalogue = buildCatalogue(examples, tour);
    expect(doc.querySelector('.pg-switch-tree')?.getAttribute('role')).toBe('tree');
    expect(doc.querySelector('.pg-switch-fallback')).toBeNull();

    // One row per group, plus the projects of whichever groups are open. Every
    // group is shut on a fresh envelope except "Yours" and the one holding the
    // project that loaded, so this is far fewer rows than the flat list was.
    const groupRows = Array.from(
      doc.querySelectorAll('.pg-switch-group .pg-switch-label'),
      (n) => (n as { textContent: string }).textContent,
    );
    expect(groupRows).toEqual(['Mine', 'Tour', 'Examples']);
    expect(doc.querySelectorAll('.pg-switch-project').length).toBe(catalogue.length);

    // The default pick is open, revealed inside its group, and showing files.
    const openProject = doc.querySelector('.pg-switch-project[aria-current="true"]')!;
    expect(openProject).not.toBeNull();
    expect(openProject.getAttribute('aria-expanded')).toBe('true');
    const files = doc.querySelectorAll('.pg-switch-file');
    expect(files.length).toBeGreaterThanOrEqual(1);
    // …with exactly one of them marked as the file the editor is showing.
    expect(doc.querySelectorAll('.pg-switch-file[aria-current="true"]')).toHaveLength(1);

    // The file strip over the editor lists the same files as the tree, in
    // order, with the open one selected; it is a switch, so it carries no
    // rename or delete of its own.
    const strip = Array.from(doc.querySelectorAll('.pg-files .pg-file .pg-file-name'), (b) => (b as { textContent: string }).textContent);
    const treeFiles = Array.from(files, (r) => (r.querySelector('.pg-switch-label') as { textContent: string } | null)?.textContent ?? '');
    expect(strip).toEqual(treeFiles);
    expect(doc.querySelectorAll('.pg-files .pg-file[aria-selected="true"]')).toHaveLength(1);
    expect(doc.querySelectorAll('.pg-files .pg-switch-action')).toHaveLength(0);
    expect(doc.querySelector('.pg-files .pg-file-add')?.getAttribute('aria-label')).toBe('New file');

    // A roving tabindex, so the whole tree is one tab stop rather than 22.
    const stops = Array.from(doc.querySelectorAll('.pg-switch-row')).filter(
      (r) => (r as unknown as { tabIndex: number }).tabIndex === 0,
    );
    expect(stops).toHaveLength(1);
    // The editor panel is labelled by the strip's current tab.
    const labelledBy = doc.querySelector('.pg-editor-wrap')?.getAttribute('aria-labelledby') ?? '';
    expect(labelledBy).not.toBe('');
    expect(doc.querySelector(`#${labelledBy}`)?.classList.contains('pg-file')).toBe(true);
    expect(doc.querySelector(`#${labelledBy}`)?.getAttribute('aria-selected')).toBe('true');

    // The footer under the editor is gone, and so is the dock before it: the
    // counts are on the folded bottom panel's line, the list is the panel's
    // Problems tab, and the settings form is the rail's Settings panel.
    expect(doc.querySelector('.pg-dock')).toBeNull();
    expect(doc.querySelector('.pg-footer')).toBeNull();
    expect(doc.querySelector('.pg-term-line .pg-footer-counts-text')?.textContent).toBe('0 errors · 0 warnings');
    expect(doc.querySelector('.pg-footer-counts')?.getAttribute('data-severity')).toBe('none');
    // No analysis lands in this harness, so the stats are the lines alone.
    expect(doc.querySelector('.pg-editor-foot .pg-footer-stats')?.textContent).toMatch(/^\d+ lines?$/);
    expect(doc.querySelector('.pg-drawer')?.getAttribute('data-tab')).toBe('console');
    expect(doc.querySelector('.pg-problems')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-problems .pg-diag')).not.toBeNull();
    expect(Array.from(doc.querySelectorAll('.pg-rail-btn'), (b) => b.textContent?.trim())).toEqual(['Download .wasm', 'Code', 'Library', 'Agent', 'Settings', 'Theme', 'Docs', 'Gallery']);
    // The source is a side panel: the strip's control closes it and the
    // rail's Code item, always there, opens it again.
    const pgRoot = doc.querySelector('.pg') as unknown as { dataset: Record<string, string | undefined> };
    const codeHide = doc.querySelector('.pg-code-hide') as unknown as { click(): void; getAttribute(n: string): string | null };
    const codeShow = doc.querySelector('.pg-code-show') as unknown as { click(): void; hidden: boolean; getAttribute(n: string): string | null };
    expect(codeShow.hidden).toBe(false);
    expect(codeShow.getAttribute('aria-pressed')).toBe('true');
    codeHide.click();
    expect(pgRoot.dataset.code).toBe('hidden');
    expect(codeShow.getAttribute('aria-pressed')).toBe('false');
    expect(codeHide.getAttribute('aria-expanded')).toBe('false');
    codeShow.click();
    expect(pgRoot.dataset.code).toBe('shown');
    expect(codeShow.getAttribute('aria-pressed')).toBe('true');
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-side [data-side-panel="settings"] .pg-settings')).not.toBeNull();
    expect(doc.querySelector('.pg-side [data-side-panel="agent"] .pg-connect-agent')).not.toBeNull();

    // The drawer is the frame's third row: the session's console and the
    // memory panel, folded to one line until asked for. It left the output
    // pane, so the canvas region never shares its height with it.
    const drawer = doc.querySelector('.pg-drawer')!;
    expect(doc.querySelector('.pg-output .pg-drawer')).toBeNull();
    expect(doc.querySelector('.pg-term .pg-drawer')).not.toBeNull();
    expect((doc.querySelector('.pg-term') as unknown as { dataset: Record<string, string> }).dataset.open).toBe('false');
    expect(drawer.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-term-line .pg-term-title')?.textContent).toMatch(/^circ-compile \S+\.circ --sim$/);
    expect(doc.querySelector('.pg-term-line .pg-term-cmd')?.textContent).toBe('');
    expect(doc.querySelector('.pg-term-line .pg-term-reply')?.textContent).toBe('Compile a circuit first.');
    expect(doc.querySelector('.pg-term-mem')?.getAttribute('aria-disabled')).toBe('true');
    expect(doc.querySelector('.pg-drawer-splitter')?.getAttribute('aria-orientation')).toBe('horizontal');
    expect(Array.from(doc.querySelectorAll('.pg-drawer-tab'), (b) => b.getAttribute('data-drawer-tab'))).toEqual(['console', 'problems']);
    expect(doc.querySelector('.pg-console-tab')?.textContent).toBe('Console');
    expect(doc.querySelector('.pg-console-caret')).not.toBeNull();
    // The memory tab is always there: the default pick declares no rom or
    // ram, and the section says so rather than vanishing.
    expect(doc.querySelector('.pg-bench-section[data-bench="memory"]')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-bench-tab[data-bench-tab="memory"]')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-mem-none')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-bench .pg-drawer-mem')).not.toBeNull();
    expect(doc.querySelector('.pg-mem')?.textContent).toBe('');
    expect(doc.querySelector('.pg-footer .pg-mem')).toBeNull();
    // The console: a scrollback and a prompt, shut until a session exists,
    // with the same sentence Simulate shows for why.
    expect(doc.querySelector('.pg-drawer .pg-console-log')).not.toBeNull();
    // An editor's terminal: a bar naming the command it runs, with its actions.
    expect(doc.querySelector('.pg-console-title')?.textContent).toMatch(/^circ-compile \S+\.circ --sim$/);
    const consoleButtons = Array.from(
      doc.querySelectorAll('.pg-console-head .pg-console-btn'),
      (b) => (b as unknown as { dataset: Record<string, string> }).dataset.console,
    );
    expect(consoleButtons).toEqual(['clear', 'script', 'log']);
    const prompt = doc.querySelector('.pg-console-in') as unknown as { disabled: boolean } | null;
    expect(prompt?.disabled).toBe(true);
    expect(doc.querySelector('.pg-console-note')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-console-note')?.textContent).toBe('Compile a circuit first.');
    expect(doc.querySelector('.pg-console-log')?.textContent).toBe('');
    // The rom image boxes left Settings for it, and left nothing behind.
    expect(doc.querySelector('[data-footer-panel="settings"] .pg-rom-group')).toBeNull();
    expect(doc.querySelector('[data-footer-panel="settings"] .pg-rom-box')).toBeNull();

    // Both moved OUT of the output pane. A duplicate left behind would give
    // the settings two sets of live controls bound to one store.
    const output = doc.querySelector('.pg-output')!;
    expect(output.querySelectorAll('.pg-diag')).toHaveLength(0);
    // The Schematic's two toggles are the only settings in the region, on the
    // same attribute the footer's form binds, so one binding paints both.
    expect(Array.from(output.querySelectorAll('.pg-view-tools[data-for="schematic"] [data-setting]'), (e) => e.getAttribute('data-setting'))).toEqual(['expandMacros', 'expandDisplay']);
    expect(doc.querySelectorAll('.pg-diag')).toHaveLength(1);
    // The editor pane holds the source and nothing else: the settings form
    // is the rail's panel and the list is the bottom panel's.
    const editorPane = doc.querySelector('.pg-editor')!;
    expect(editorPane.querySelectorAll('[data-setting]')).toHaveLength(0);
    expect(doc.querySelectorAll('.pg-side .pg-settings [data-setting]').length).toBeGreaterThan(0);
    expect(doc.querySelector('.pg-term .pg-diag')).not.toBeNull();

    // The canvas region's furniture: the view switch with its three views,
    // the Data button carrying the card, the hint and zoom lines. The output
    // strip and its tooltip are gone.
    const views = Array.from(
      doc.querySelectorAll('.pg-view-switch [role=tab]'),
      (b) => (b as unknown as { dataset: Record<string, string> }).dataset.view,
    );
    expect(views).toEqual(['live', 'schematic', 'truth']);
    expect(doc.querySelector('.pg-view-tab[data-view="schematic"]')?.getAttribute('aria-selected')).toBe('true');
    expect(doc.querySelector('.pg-tabs')).toBeNull();
    expect(doc.querySelector('#pg-tab-tip-truth')).toBeNull();
    expect(doc.querySelector('.pg-panel')).toBeNull();
    // No analysis lands in this harness, so the truth view is not blocked and
    // the note beside the switch says nothing.
    expect(doc.querySelector('.pg-view-tab[data-view="truth"]')?.getAttribute('aria-disabled')).toBe('false');
    // No analysis, no rows: the chip says only the cap.
    expect(doc.querySelector('.pg-truth-chip')?.textContent).toBe('cap 12');
    expect(doc.querySelector('.pg-truth-card .pg-table')).not.toBeNull();
    // The region wears the view, and the Schematic's size line starts empty.
    expect((doc.querySelector('.pg-output') as unknown as { dataset: Record<string, string> }).dataset.view).toBe('schematic');
    expect(doc.querySelector('.pg-size')?.textContent).toBe('0 × 0 chars');
    expect(doc.querySelector('.pg-view-bar [data-for="schematic"][data-copy="preview"]')).not.toBeNull();
    expect(doc.querySelector('.pg-data-btn')?.getAttribute('aria-expanded')).toBe('false');
    // The Pins section of the Bench: a group in a column, not a dialog.
    expect(doc.querySelector('.pg-bench .pg-data-card')?.getAttribute('role')).toBe('group');
    expect(doc.querySelector('.pg-data-card')?.getAttribute('aria-label')).toBe('Pins');
    expect(Array.from(doc.querySelectorAll('.pg-bench-tab'), (b) => b.getAttribute('data-bench-tab'))).toEqual(['pins', 'clock', 'memory', 'faces', 'engine']);
    expect(Array.from(doc.querySelectorAll('.pg-bench-section'), (b) => b.getAttribute('data-bench'))).toEqual(['pins', 'clock', 'memory', 'faces', 'engine']);
    expect(doc.querySelector('.pg-data-card')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-data-card .pg-data')).not.toBeNull();
    expect(doc.querySelector('.pg-data-card .pg-data-reset')).not.toBeNull();
    expect(doc.querySelector('.pg-hint')).not.toBeNull();
    expect(doc.querySelector('.pg-zoom .pg-zoom-pct')?.textContent).toBe('100%');
    expect(doc.querySelector('.pg-zoom .pg-zoom-fit')?.getAttribute('aria-disabled')).toBe('true');
    expect(doc.querySelector('.pg-sim-mount')?.classList.contains('lc-mount')).toBe(false);

    // The bench's chrome: no site nav or footer; a nav with the wordmark, the
    // breadcrumb naming the open project, the status cluster, the two
    // actions and the theme toggle; a status line with the identity, the
    // footer's signature and the promise. The status bar is gone.
    expect(doc.querySelector('.site-nav')).toBeNull();
    expect(doc.querySelector('.site-footer')).toBeNull();
    expect(doc.querySelector('.pg-statusbar')).toBeNull();
    expect(doc.querySelector('.pg-nav .pg-brand')?.getAttribute('href')).not.toBeNull();
    const defaultPick = catalogue[0];
    expect(doc.querySelector('.pg-crumb-group')?.textContent).toBe('Examples /');
    expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe(defaultPick.label);
    // The cluster moved with its state: the harness has no worker, so the
    // word is whatever the pipeline says, never blank.
    expect(doc.querySelector('.pg-nav .pg-dot')?.getAttribute('data-state')).not.toBeNull();
    expect(doc.querySelector('.pg-nav .pg-status-label')?.textContent).not.toBe('');
    expect(doc.querySelector('.pg-nav .pg-download')).not.toBeNull();
    expect(doc.querySelector('.pg-nav .pg-share')).not.toBeNull();
    expect(doc.querySelector('.pg-nav .theme-toggle')).not.toBeNull();
    expect(doc.querySelector('.pg-statusline .pg-status-identity')).not.toBeNull();
    expect(doc.querySelector('.pg-statusline .signature .heart')).not.toBeNull();
    expect(doc.querySelector('.pg-statusline .pg-agent-activity')?.textContent).toBe('Agent active');
    expect(doc.querySelector('.pg-statusline .pg-agent-activity')?.getAttribute('data-state')).toBe('active');
    expect(doc.querySelector('.pg-statusline .pg-status[role="status"]')).not.toBeNull();
    // The banner lives inside the source pane, not among the frame's rows.
    expect(doc.querySelector('.pg-body > .pg-banner')).not.toBeNull();

    // The workbench furniture, and the body grid in order: the tree's card
    // first (hidden, and positioned out of the grid), then source, hairline,
    // canvas.
    expect(doc.querySelector('.pg-splitter')).not.toBeNull();
    expect(doc.querySelector('.pg-settings')).not.toBeNull();
    // happy-dom's Element is structurally its own; `className` is all this needs.
    const regions = Array.from(
      doc.querySelector('.pg-body')?.children ?? [],
      (c) => (c as { className: string }).className,
    );
    expect(regions).toEqual(['pg-banner', 'pg-rail', 'pg-side', 'pg-editor', 'pg-splitter', 'pg-output', 'pg-bench-splitter', 'pg-bench', 'pg-term']);
    expect(doc.querySelector('.pg-switch')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-ws')).toBeNull();
    // The source column is the splitter, in pixels, at the design's default.
    expect((doc.querySelector('.pg-body') as unknown as { style: { getPropertyValue(n: string): string } }).style.getPropertyValue('--pg-source-w')).toBe('480px');
  });

  test('the strip switches files and adds one', () => drive((doc) => {
    const tabs = () => Array.from(doc.querySelectorAll('.pg-files .pg-file .pg-file-name'), (b) => (b as { textContent: string }).textContent);
    const selected = () => (doc.querySelector('.pg-files .pg-file[aria-selected="true"] .pg-file-name') as { textContent: string } | null)?.textContent;
    const before = tabs();
    // `+ file` adds a file before the root (the last file is the root) and
    // selects it; the tree shows the same file.
    (doc.querySelector('.pg-file-add') as unknown as { click(): void }).click();
    const after = tabs();
    expect(after).toHaveLength(before.length + 1);
    expect(after[after.length - 1]).toBe(before[before.length - 1]);
    expect(selected()).toBe(after[after.length - 2]);
    expect((doc.querySelector('.pg-switch-file[aria-current="true"] .pg-switch-label') as { textContent: string } | null)?.textContent).toBe(selected() ?? '');
    // Only the selected tab is a tab stop, and a click on another switches.
    const stops = Array.from(doc.querySelectorAll('.pg-files .pg-file')).filter((b) => (b as unknown as { tabIndex: number }).tabIndex === 0);
    expect(stops).toHaveLength(1);
    (doc.querySelectorAll('.pg-files .pg-file')[after.length - 1] as unknown as { click(): void }).click();
    expect(selected()).toBe(after[after.length - 1]);
    expect(doc.querySelector('.pg-editor-wrap')?.getAttribute('aria-labelledby')).toBe(`pg-file-${after.length - 1}`);
    // Leave the project as it was found: the tree's delete, armed then made.
    const deleteOn = () => doc.querySelector('.pg-switch-file .pg-switch-action[aria-label^="Delete"]') as unknown as { click(): void };
    deleteOn().click();
    deleteOn().click();
    expect(tabs()).toEqual(before);
  }));

  test('the view switch shows one view, and the Data button opens the card', () => drive((doc) => {
    const view = (name: string) => doc.querySelector(`.pg-view-tab[data-view="${name}"]`) as unknown as { click(): void; getAttribute(n: string): string | null; tabIndex: number };
    const panel = (name: string) => doc.querySelector(`[data-view-panel="${name}"]`)!;
    const region = doc.querySelector('.pg-output') as unknown as { dataset: Record<string, string> };
    const press = (el: unknown, key: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { KeyboardEvent: new (t: string, o: unknown) => unknown })
          .KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );

    view('live').click();
    expect(view('live').getAttribute('aria-selected')).toBe('true');
    expect(region.dataset.view).toBe('live');
    expect(panel('live').hasAttribute('hidden')).toBe(false);
    expect(panel('schematic').hasAttribute('hidden')).toBe(true);
    expect(panel('truth').hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-hint')?.textContent).toBe('Click a pin to toggle · hover a part to find it in the source');
    // Live exposes the terminal row.
    expect(doc.querySelector('.pg-term')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-drawer')?.hasAttribute('hidden')).toBe(false);
    // One tab stop, and the arrows move it.
    const stops = Array.from(doc.querySelectorAll('.pg-view-switch [role=tab]')).filter((b) => (b as unknown as { tabIndex: number }).tabIndex === 0);
    expect(stops).toHaveLength(1);
    press(view('live'), 'ArrowRight');
    expect(view('schematic').getAttribute('aria-selected')).toBe('true');
    press(view('schematic'), 'End');
    expect(view('truth').getAttribute('aria-selected')).toBe('true');
    press(view('truth'), 'Home');
    expect(view('live').getAttribute('aria-selected')).toBe('true');
    view('schematic').click();
    expect(view('schematic').getAttribute('aria-selected')).toBe('true');
    expect(doc.querySelector('.pg-hint')?.textContent).toBe('');
    // The bottom panel is under every view: its Problems are the source's.
    expect(doc.querySelector('.pg-term')?.hasAttribute('hidden')).toBe(false);

    // The Data button toggles the card over whichever view, and the region
    // says so for the view's inset.
    const data = doc.querySelector('.pg-data-btn') as unknown as { click(): void; getAttribute(n: string): string | null };
    data.click();
    expect(data.getAttribute('aria-expanded')).toBe('true');
    expect(doc.querySelector('.pg-data-card')?.hasAttribute('hidden')).toBe(false);
    expect(region.dataset.dataOpen).toBe('true');
    expect(view('schematic').getAttribute('aria-selected')).toBe('true');
    data.click();
    expect(data.getAttribute('aria-expanded')).toBe('false');
    expect(doc.querySelector('.pg-data-card')?.hasAttribute('hidden')).toBe(true);
    expect(region.dataset.dataOpen).toBe('false');
  }));

  test('the collapsed console reflects a ready session before the first interaction', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<SimSession | null>;
    } }).__playground;
    const prompt = doc.querySelector('.pg-console-in') as unknown as HTMLInputElement;
    const reply = () => doc.querySelector('.pg-term-reply')!.textContent;
    (doc.querySelector('.pg-view-tab[data-view="live"]') as unknown as HTMLElement).click();
    try {
      expect(reply()).toBe('Compile a circuit first.');
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/half-adder.wasm'))), 'built');
      const session = await island.getSession();
      expect(session?.isAlive).toBe(true);
      expect(prompt.disabled).toBe(false);
      expect(doc.querySelector('.pg-console-note')?.hasAttribute('hidden')).toBe(true);
      expect(doc.querySelector('.pg-drawer')?.getAttribute('data-open')).toBe('false');
      // No pin edit, console command or drawer opening has repainted the line.
      expect(reply()).toBe('pin carry out 1');
      island.hooks.onArtifact(null, 'files-changed');
      expect(prompt.disabled).toBe(true);
      expect(doc.querySelector('.pg-console-note')?.hasAttribute('hidden')).toBe(false);
      expect(reply()).toBe('Compile a circuit first.');
    } finally {
      island.hooks.onArtifact(null, 'files-changed');
      (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as HTMLElement).click();
    }
  }));

  test('a pasted script runs line by line in the console', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<SimSession | null>;
    } }).__playground;
    const prompt = doc.querySelector('.pg-console-in') as unknown as HTMLInputElement;
    const paste = async (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
      prompt.dispatchEvent(event);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
      return event.defaultPrevented;
    };
    (doc.querySelector('.pg-view-tab[data-view="live"]') as unknown as HTMLElement).click();
    try {
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/half-adder.wasm'))), 'built');
      const session = (await island.getSession())!;
      // One line is left to the browser: it is text for the prompt.
      expect(await paste('set a 1')).toBe(false);
      // A script: comment and blank lines included, the last line unfinished.
      prompt.value = 'set ';
      prompt.setSelectionRange(4, 4);
      expect(await paste('a 1\n# then b\n\nset b 1\nget carry\nget su')).toBe(true);
      const log = doc.querySelector('.pg-console-log')!.textContent!.trimEnd().split('\n');
      expect(log.slice(-7)).toEqual(['> set a 1', 'ok', '> # then b', '> set b 1', 'ok', '> get carry', 'ok 0x1 0x1']);
      expect(session.get('carry')).toMatchObject({ ok: true, value: { value: 1n, defined: 1n } });
      expect(prompt.value).toBe('get su');
      expect(doc.querySelector('.pg-status')?.textContent).toBe('Ran 4 pasted lines.');
    } finally {
      prompt.value = '';
      island.hooks.onArtifact(null, 'files-changed');
      (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as HTMLElement).click();
    }
  }));

  test('settings retain Compile, Simulation and Editor while each view owns its controls', () => drive((doc) => {
    expect(Array.from(doc.querySelectorAll('.pg-settings legend'), (e) => e.textContent)).toEqual(['Compile', 'Editor', 'Simulation']);
    expect(Array.from(doc.querySelectorAll('.pg-settings [data-setting]'), (e) => e.getAttribute('data-setting'))).toEqual(['warningsAsErrors']);
    // The engine and the chip faces are the session's, so the Bench has them.
    expect(Array.from(doc.querySelectorAll('.pg-bench .pg-bench-name'), (e) => e.textContent)).toEqual(['Pins', 'Clock', 'Memory', 'Faces', 'Engine']);
    expect(Array.from(doc.querySelectorAll('.pg-bench-section[data-bench="engine"] [data-setting]'), (e) => e.getAttribute('data-setting'))).toEqual(['engine', 'engine']);
    // The event engine is the default.
    expect((doc.querySelector('#pg-engine-event') as unknown as HTMLInputElement).checked).toBe(true);
    expect((doc.querySelector('#pg-engine-compiled') as unknown as HTMLInputElement).checked).toBe(false);
    expect(doc.querySelectorAll('[data-setting="expandMacros"]')).toHaveLength(1);
    expect(doc.querySelectorAll('[data-setting="expandDisplay"]')).toHaveLength(1);
    expect(doc.querySelector('#pg-set-values')).toBeNull();
    expect(doc.querySelectorAll('[data-setting="truthTableCap"]')).toHaveLength(1);
    expect(doc.querySelector('.pg-truth-tools #pg-set-cap')).not.toBeNull();
    const field = (key: string) => doc.querySelector(`[data-editor-setting="${key}"]`) as unknown as HTMLInputElement;
    const number = (key: string, value: string) => { field(key).value = value; field(key).dispatchEvent(new Event('change', { bubbles: true })); };
    const currentId = () => doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick');
    const beforeId = currentId();
    const text = () => doc.querySelector('.cm-content')!.textContent;
    const beforeText = text();
    (doc.querySelector('.pg-rail-btn[data-side="settings"]') as unknown as HTMLElement).click();
    field('wrapLines').click();
    number('fontSize', '18'); number('tabSize', '4');
    expect(doc.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(false);
    expect((doc.querySelector('.cm-scroller') as unknown as HTMLElement).style.fontSize).toBe('18px');
    expect(currentId()).toBe(beforeId);
    expect(text()).toBe(beforeText);
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem(STORE_KEY)!).editor).toEqual({ wrapLines: false, fontSize: 18, tabSize: 4 });
    number('fontSize', '99');
    expect(field('fontSize').value).toBe('24');
    number('fontSize', '');
    expect(field('fontSize').value).toBe('24');
    // Restore the defaults for the remaining island walk.
    field('wrapLines').click(); number('fontSize', '14'); number('tabSize', '2');
    (doc.querySelector('.pg-rail-btn[data-side="settings"]') as unknown as HTMLElement).click();
    (doc.querySelector('.pg-view-tab[data-view="truth"]') as unknown as HTMLElement).click();
    const cap = doc.querySelector('#pg-set-cap') as unknown as HTMLInputElement;
    cap.value = '99'; cap.dispatchEvent(new Event('change', { bubbles: true }));
    expect(cap.value).toBe('24');
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem(STORE_KEY)!).settings.truthTableCap).toBe(24);
    cap.value = '12'; cap.dispatchEvent(new Event('change', { bubbles: true }));
    (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as HTMLElement).click();
  }));

  test('the Data card edits a real session, shares its build and rebinds after a new artifact', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<SimSession | null>; showData(): Promise<void>;
    } }).__playground;
    const bytes = new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/four-bit-adder.wasm')));
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const press = (target: HTMLElement, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const card = doc.querySelector('.pg-data-card') as unknown as HTMLElement;
    const field = () => doc.querySelector('.pg-data-row[data-name="a"] .pg-data-in') as unknown as HTMLInputElement;
    const base = () => (doc.querySelector('.pg-data-base input:checked') as unknown as HTMLInputElement).value;
    const originalBase = base();
    try {
      island.hooks.onArtifact(bytes, 'compiled');
      const [session, other] = await Promise.all([island.getSession(), island.getSession()]);
      expect(session).not.toBeNull();
      expect(session === other).toBe(true);
      click('.pg-data-btn');
      await island.showData();
      expect(doc.querySelectorAll('.pg-data-section')).toHaveLength(2);
      expect(doc.querySelectorAll('.pg-data-row')).toHaveLength(4);
      expect(doc.querySelector('.pg-data table')).toBeNull();
      expect(doc.querySelector('.pg-data-summary')?.textContent).toBe('2 in · 2 out');
      click('.pg-data-base input[value="hex"]');
      expect(base()).toBe('hex');
      field().value = '0x3';
      press(field(), 'Enter');
      expect(session!.get('a')).toMatchObject({ ok: true, value: { value: 3n } });
      expect(doc.querySelector('.pg-console-log')?.textContent).toContain('set a 0x3');
      expect(doc.querySelector('.pg-data-row[data-kind="out"] .pg-data-out')?.textContent).toBe('0x3');
      click('.pg-data-base input[value="decimal"]');
      expect((doc.querySelector('.pg-data-base input[value="decimal"]') as unknown as HTMLInputElement).checked).toBe(true);
      expect(field().value).toBe('3');
      field().value = '99';
      press(field(), 'Enter');
      expect(field().getAttribute('aria-invalid')).toBe('true');
      press(field(), 'Escape');
      expect(field().value).toBe('3');
      expect(card.hidden).toBe(false);
      // The section is a column, not a dialog: Escape reverts a field and
      // nothing more, and the head folds it.
      press(field(), 'Escape');
      expect(card.hidden).toBe(false);
      click('.pg-data-btn');
      expect(card.hidden).toBe(true);
      // Same shape, new artifact: controls must drive the new session.
      island.hooks.onArtifact(new Uint8Array(bytes), 'compiled');
      const next = await island.getSession();
      expect(next === session).toBe(false);
      click('.pg-data-btn');
      await island.showData();
      field().value = '5';
      field().dispatchEvent(new Event('blur'));
      expect(next!.get('a')).toMatchObject({ ok: true, value: { value: 5n } });
      click('.pg-data-reset');
      for (let i = 0; i < 100 && (doc.querySelector('.pg-data-reset') as unknown as HTMLButtonElement).disabled; i++) await new Promise((r) => setTimeout(r, 1));
      expect(next!.get('a')).toMatchObject({ ok: true, value: { defined: 0n } });
      expect(doc.querySelector('.pg-console-log')?.textContent).toContain('reset');
      // A scalar artifact exercises the round knob, including unknown.
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/half-adder.wasm'))), 'compiled');
      await island.showData();
      const knob = doc.querySelector('.pg-data-toggle') as unknown as HTMLButtonElement;
      expect(knob.textContent).toBe('0');
      knob.click();
      expect(knob.textContent).toBe('1');
      expect(knob.getAttribute('aria-pressed')).toBe('true');
      expect(doc.querySelector('.pg-console-log')?.textContent).toContain('set a 0x1');
    } finally {
      if (!card.hidden) click('.pg-data-btn');
      island.hooks.onArtifact(null, 'files-changed');
      const radio = doc.querySelector(`.pg-data-base input[value="${originalBase}"]`) as unknown as HTMLInputElement;
      radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }));

  test('the Bench tabs unfold and scroll, sections fold and remember, and pins filter and flip bit by bit', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<SimSession | null>; showData(): Promise<void>;
    } }).__playground;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const tab = (id: string) => doc.querySelector(`.pg-bench-tab[data-bench-tab="${id}"]`)!;
    const fold = (id: string) => doc.querySelector(`.pg-bench-section[data-bench="${id}"] .pg-bench-fold`)!;
    const body = (id: string) => doc.getElementById(fold(id).getAttribute('aria-controls')!) as unknown as HTMLElement;
    const stored = () => JSON.parse(lastWindow!.localStorage.getItem(STORE_KEY)!) as { dataOpen: boolean; bench: { collapsed: string[] } };
    const flush = () => { lastWindow!.dispatchEvent(new lastWindow!.Event('pagehide')); };
    const card = doc.querySelector('.pg-data-card') as unknown as HTMLElement;
    try {
      // A tab unfolds its section, lights itself and takes the focus there.
      expect(card.hidden).toBe(true);
      click('.pg-bench-tab[data-bench-tab="pins"]');
      expect(card.hidden).toBe(false);
      expect(tab('pins').getAttribute('aria-current')).toBe('true');
      expect(doc.activeElement === (card as unknown)).toBe(true);
      click('.pg-bench-tab[data-bench-tab="engine"]');
      expect(tab('engine').getAttribute('aria-current')).toBe('true');
      expect(tab('pins').hasAttribute('aria-current')).toBe(false);
      // Memory is always a tab, with or without a rom or ram.
      click('.pg-bench-tab[data-bench-tab="memory"]');
      expect(tab('memory').getAttribute('aria-current')).toBe('true');
      click('.pg-bench-tab[data-bench-tab="engine"]');
      expect(tab('engine').getAttribute('aria-current')).toBe('true');

      // A head folds its section, and the envelope remembers which.
      (fold('engine') as unknown as HTMLElement).click();
      expect(fold('engine').getAttribute('aria-expanded')).toBe('false');
      expect(body('engine').hidden).toBe(true);
      (fold('faces') as unknown as HTMLElement).click();
      flush();
      expect(stored().bench.collapsed).toEqual(['engine', 'faces']);
      expect(stored().dataOpen).toBe(true);
      (fold('faces') as unknown as HTMLElement).click();
      click('.pg-bench-tab[data-bench-tab="engine"]');
      expect(body('engine').hidden).toBe(false);
      flush();
      expect(stored().bench.collapsed).toEqual([]);

      // Four-bit inputs: a cell a bit beside the field, and a filter over the rows.
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/four-bit-adder.wasm'))), 'compiled');
      const session = await island.getSession();
      await island.showData();
      const row = (name: string) => doc.querySelector(`.pg-data-row[data-name="${name}"]`)!;
      const bits = (name: string) => Array.from(row(name).querySelectorAll('.pg-data-bit'), (b) => b.textContent).join('');
      expect(row('a').querySelectorAll('.pg-data-bit')).toHaveLength(4);
      expect(row('a').querySelector('.pg-data-in')).not.toBeNull();
      session!.set('a', 0n, 15n);
      expect(bits('a')).toBe('0000');
      (row('a').querySelector('.pg-data-bit[data-bit="1"]') as unknown as HTMLElement).click();
      expect(session!.get('a')).toMatchObject({ ok: true, value: { value: 2n, defined: 15n } });
      expect(bits('a')).toBe('0010');
      (row('a').querySelector('.pg-data-bit[data-bit="3"]') as unknown as HTMLElement).click();
      expect(bits('a')).toBe('1010');
      expect(row('a').querySelector('.pg-data-bit[data-bit="3"]')!.getAttribute('aria-pressed')).toBe('true');
      expect((row('a').querySelector('.pg-data-in') as unknown as HTMLInputElement).value).toMatch(/^(0xA|0b1010|10)$/);
      // Outputs are read as a value, never as cells.
      expect(doc.querySelectorAll('.pg-data-row[data-kind="out"] .pg-data-bit')).toHaveLength(0);

      const filter = doc.querySelector('.pg-bench-filter-in') as unknown as HTMLInputElement;
      const type = (text: string) => { filter.value = text; filter.dispatchEvent(new Event('input', { bubbles: true })); };
      const shown = () => Array.from(doc.querySelectorAll('.pg-data-row:not([data-filtered])'), (r) => r.getAttribute('data-name'));
      const all = shown();
      type('b');
      expect(shown()).toEqual(all.filter((n) => n!.includes('b')));
      expect(doc.querySelector('.pg-bench-filter-count')!.textContent).toBe(`${shown().length} of ${all.length}`);
      type('zz');
      expect(shown()).toEqual([]);
      expect(doc.querySelector('.pg-bench-filter-count')!.textContent).toBe('No pin matches “zz”.');
      filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(filter.value).toBe('');
      expect(shown()).toEqual(all);
    } finally {
      if (!card.hidden) click('.pg-data-btn');
      island.hooks.onArtifact(null, 'files-changed');
    }
  }));

  test('the truth table renders as a card of rows that drive', async () => {
    type Island = { renderTruth(json: string): Promise<void> };
    // Through the async driver: the view's module is a dynamic import, and
    // the chunk's preload helper reads `document`, which only the driver has
    // installed.
    await driveAsync(async (doc) => {
      const island = (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
      await island.renderTruth('{"inputs":["a","b[2]"],"outputs":["out"],"rows":[{"in":[0,0],"out":[0]},{"in":[1,3],"out":[1]},{"in":[0,1],"out":[null]}]}');
      const heads = Array.from(doc.querySelectorAll('.pg-truth-card th'), (th) => (th as { textContent: string }).textContent);
      expect(heads).toEqual(['a', 'b[2]', 'out']);
      expect(doc.querySelector('.pg-truth-card th[data-symbol-name="b"]')).not.toBeNull();
      expect(doc.querySelector('.pg-truth-card th.pg-truth-first-out')?.textContent).toBe('out');
      const rows = Array.from(doc.querySelectorAll('.pg-truth-card tr[data-row]'));
      expect(rows).toHaveLength(3);
      const cells = (r: unknown) => Array.from((r as { children: ArrayLike<{ textContent: string; className: string }> }).children);
      // A bit is its digit; a bus is spelled in the reader's base (binary by default); unknown is a question.
      expect(cells(rows[1]).map((c) => c.textContent)).toEqual(['1', '0b11', '1']);
      expect(cells(rows[1]).map((c) => c.className)).toEqual(['pg-truth-high', 'pg-truth-high', 'pg-truth-high pg-truth-first-out']);
      expect(cells(rows[2]).map((c) => c.textContent)).toEqual(['0', '0b01', '?']);
      expect(cells(rows[2])[2].className).toContain('pg-truth-unknown');
      // The chip counts the rows now.
      expect(doc.querySelector('.pg-truth-chip')?.textContent).toBe('3 rows · cap 12');
      // No session in this harness: a row click is refused in the status
      // line, and nothing throws.
      (rows[1] as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 50));
      expect(doc.querySelector('.pg-status')?.textContent).toBe('Compile a circuit first.');
      expect(doc.querySelector('.pg-truth-card tr[aria-current="true"]')).toBeNull();
    });
  });

  test('the breadcrumb opens the switcher without reflow and gives focus back', () => drive((doc) => {
    const press = (el: unknown, key: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { KeyboardEvent: new (t: string, o: unknown) => unknown })
          .KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    const body = doc.querySelector('.pg-body') as unknown as { style: { getPropertyValue(n: string): string } };
    const crumb = doc.querySelector('.pg-crumb') as unknown as { click(): void; getAttribute(n: string): string | null };
    const before = body.style.getPropertyValue('--pg-source-w');
    const editor = doc.querySelector('.pg-editor') as unknown as HTMLElement;
    const width = editor.offsetWidth;
    crumb.click();
    expect(crumb.getAttribute('aria-expanded')).toBe('true');
    expect(doc.querySelector('.pg-switch')?.hasAttribute('hidden')).toBe(false);
    // The Library is the rail's panel: it opens beside the editor, and the
    // rail's button says so.
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-rail-btn[data-side="library"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(doc.activeElement === doc.querySelector('.pg-switch-query')).toBe(true);
    expect(doc.querySelector('.pg-crumb-chevron')?.getAttribute('data-open')).toBe('true');
    // Opening the card moves nothing on the bench.
    expect(body.style.getPropertyValue('--pg-source-w')).toBe(before);
    expect(editor.offsetWidth).toBe(width);
    press(doc.querySelector('.pg-switch-query'), 'Escape');
    expect(crumb.getAttribute('aria-expanded')).toBe('false');
    expect(doc.querySelector('.pg-switch')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(true);
    expect(doc.querySelector('.pg-rail-btn[data-side="library"]')?.getAttribute('aria-pressed')).toBe('false');
    expect((doc as unknown as { activeElement: unknown }).activeElement).toBe(crumb);
    expect(body.style.getPropertyValue('--pg-source-w')).toBe(before);
    expect(editor.offsetWidth).toBe(width);
  }));

  test('both search shortcuts work from the editor and yield to a text field', () => drive((doc) => {
    const content = doc.querySelector('.cm-content') as unknown as HTMLElement;
    const field = doc.querySelector('.pg-switch-query') as unknown as HTMLInputElement;
    const popup = doc.querySelector('.pg-switch') as unknown as HTMLElement;
    for (const modifier of ['metaKey', 'ctrlKey']) {
      content.focus();
      const key = new KeyboardEvent('keydown', { key: 'k', [modifier]: true, bubbles: true, cancelable: true });
      content.dispatchEvent(key);
      expect(key.defaultPrevented).toBe(true);
      expect(popup.hidden).toBe(false);
      expect(doc.activeElement === doc.querySelector('.pg-switch-query')).toBe(true);
      (doc.querySelector('.pg-rail-btn[data-side="library"]') as unknown as HTMLElement).click();
      expect(popup.hidden).toBe(true);
    }
    const other = doc.querySelector('.pg-console-in') as unknown as HTMLInputElement;
    const key = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    other.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(popup.hidden).toBe(true);
    expect(field.value).toBe('');
  }));

  test('Enter selects a sole search match; arrows walk several matches', () => drive((doc) => {
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const previous = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    const field = doc.querySelector('.pg-switch-query') as unknown as HTMLInputElement;
    const popup = doc.querySelector('.pg-switch') as unknown as HTMLElement;
    const press = (target: unknown, key: string) => (target as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const search = (value: string) => { field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
    click('.pg-crumb');
    search('ripple');
    press(field, 'Enter');
    expect(popup.hidden).toBe(false);
    expect(doc.activeElement?.getAttribute('data-node')).toBe('examples');
    press(doc.activeElement, 'ArrowLeft');
    expect(doc.querySelectorAll('.pg-switch-project')).toHaveLength(0);
    expect(doc.activeElement?.getAttribute('aria-expanded')).toBe('false');
    press(doc.activeElement, 'ArrowRight');
    press(doc.activeElement, 'ArrowRight');
    expect(doc.activeElement?.getAttribute('data-pick')).toBe('example:two-bit-adder');
    press(doc.activeElement, 'Enter');
    expect(popup.hidden).toBe(true);
    expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe('2-bit ripple-carry adder');
    click('.pg-crumb');
    search('4-bit ripple');
    press(field, 'Enter');
    expect(popup.hidden).toBe(true);
    expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe('4-bit ripple-carry adder');
    click('.pg-crumb');
    click(`.pg-switch-project[data-pick="${previous}"]`);
    expect(popup.hidden).toBe(true);
  }));

  test('the counts open the panel on Problems, the rail opens Settings, and both are remembered', () => drive((doc) => {
    // The playground module is imported once per process, so this reuses the
    // document the test above left behind rather than mounting a second one.
    const press = (el: unknown, key: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { KeyboardEvent: new (t: string, o: unknown) => unknown })
          .KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    const drawer = doc.querySelector('.pg-drawer') as unknown as { dataset: Record<string, string> };
    const counts = doc.querySelector('.pg-footer-counts') as unknown as { click(): void; getAttribute(n: string): string | null };
    const tab = (name: string) => doc.querySelector(`.pg-drawer-tab[data-drawer-tab="${name}"]`) as unknown as HTMLElement;
    const panel = (name: string) => doc.querySelector(`[data-drawer-panel="${name}"]`)!;
    const rail = (name: string) => doc.querySelector(`.pg-rail-btn[data-side="${name}"]`) as unknown as HTMLElement;
    const side = (name: string) => doc.querySelector(`[data-side-panel="${name}"]`)!;
    const stored = () => { window.dispatchEvent(new Event('pagehide')); return JSON.parse(localStorage.getItem(STORE_KEY)!) as { panel: string; side: string | null }; };

    if (drawer.dataset.open === 'true') (doc.querySelector('.pg-drawer-close') as unknown as HTMLElement).click();
    expect(drawer.dataset.open).toBe('false');
    // The counts open the panel on Problems, and fold it again.
    counts.click();
    expect(drawer.dataset.open).toBe('true');
    expect(drawer.dataset.tab).toBe('problems');
    expect(counts.getAttribute('aria-expanded')).toBe('true');
    expect(panel('problems').hasAttribute('hidden')).toBe(false);
    expect(panel('console').hasAttribute('hidden')).toBe(true);
    expect(tab('problems').getAttribute('aria-selected')).toBe('true');
    expect(doc.activeElement === (panel('problems') as unknown)).toBe(true);
    expect(stored().panel).toBe('problems');
    counts.click();
    expect(drawer.dataset.open).toBe('false');
    expect(counts.getAttribute('aria-expanded')).toBe('false');

    // Open, the tabs switch the body, by click and by arrow.
    counts.click();
    tab('console').click();
    expect(drawer.dataset.tab).toBe('console');
    expect(panel('console').hasAttribute('hidden')).toBe(false);
    expect(counts.getAttribute('aria-expanded')).toBe('false');
    press(tab('console'), 'ArrowRight');
    expect(drawer.dataset.tab).toBe('problems');
    expect(doc.activeElement === (tab('problems') as unknown)).toBe(true);
    // Escape in the list folds the panel and hands focus back to the counts.
    press(panel('problems'), 'Escape');
    expect(drawer.dataset.open).toBe('false');
    expect((doc as unknown as { activeElement: unknown }).activeElement).toBe(counts);
    tab('console').click();
    expect(stored().panel).toBe('console');

    // The rail: one panel at a time, a second press closes, Escape too.
    rail('settings').click();
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(false);
    expect(side('settings').hasAttribute('hidden')).toBe(false);
    expect(side('library').hasAttribute('hidden')).toBe(true);
    expect(rail('settings').getAttribute('aria-pressed')).toBe('true');
    expect(side('settings').querySelectorAll('[data-setting], [data-editor-setting]').length).toBeGreaterThan(0);
    expect(stored().side).toBe('settings');
    rail('agent').click();
    expect(side('agent').hasAttribute('hidden')).toBe(false);
    expect(side('settings').hasAttribute('hidden')).toBe(true);
    expect(rail('settings').getAttribute('aria-pressed')).toBe('false');
    expect(doc.activeElement === (side('agent') as unknown)).toBe(true);
    rail('agent').click();
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(true);
    expect(stored().side).toBeNull();
    rail('settings').click();
    press(side('settings').querySelector('[data-setting]'), 'Escape');
    expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(true);
    expect((doc as unknown as { activeElement: unknown }).activeElement).toBe(rail('settings'));
  }));

  test('stacked, the tab row shows one region and the More sheet opens the rail\'s panels', () => drive((doc) => {
    const frame = doc.querySelector('.pg') as unknown as { dataset: Record<string, string> };
    const tab = (name: string) => doc.querySelector(`.pg-mtab[data-mtab="${name}"]`) as unknown as HTMLElement;
    const more = doc.querySelector('.pg-more') as unknown as HTMLElement;
    // The row lives in the status line, so the frame keeps its four tracks.
    expect(Array.from(doc.querySelectorAll('.pg-statusline .pg-mtab'), (b) => b.getAttribute('data-mtab'))).toEqual(['code', 'circuit', 'bench', 'console', 'library']);
    expect(frame.dataset.mtab).toBe('code');
    try {
      for (const region of ['circuit', 'bench', 'console']) {
        tab(region).click();
        expect(frame.dataset.mtab).toBe(region);
        expect(tab(region).getAttribute('aria-pressed')).toBe('true');
        expect(tab('code').getAttribute('aria-pressed')).toBe('false');
      }
      // Library is the rail's panel: the tab opens it, and leaving closes nothing above the breakpoint.
      tab('library').click();
      expect(doc.querySelector('.pg-side')?.hasAttribute('hidden')).toBe(false);
      expect(doc.querySelector('[data-side-panel="library"]')?.hasAttribute('hidden')).toBe(false);
      // More is a toggle on the rail, and a region tab closes it.
      more.click();
      expect(frame.dataset.more).toBe('true');
      expect(more.getAttribute('aria-expanded')).toBe('true');
      tab('code').click();
      expect(frame.dataset.more).toBe('false');
      expect(more.getAttribute('aria-expanded')).toBe('false');
    } finally {
      tab('code').click();
      if (!doc.querySelector('.pg-side')!.hasAttribute('hidden')) (doc.querySelector('.pg-rail-btn[data-side="library"]') as unknown as HTMLElement).click();
    }
  }));

  test('diagnostics render as grid rows', () => drive((doc) => {
    type Island = { state: { mapped: unknown[] }; renderDiagnostics(): void };
    const island = (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
    const row = (over: Record<string, unknown>) => ({
      from: 0, to: 5, severity: 'error', code: 'E001', message: 'unknown component', fileName: 'main.circ',
      line: 2, column: 3, docLine: 1, tab: 0, ...over,
    });
    island.state.mapped = [
      row({}),
      row({ severity: 'warning', code: 'W002', message: 'unused wire', line: 4, column: 1 }),
      // The compiler blamed a builtin file: no buffer, no jump.
      row({ severity: 'warning', code: 'W003', fileName: '<builtin>/xor.circ', from: null, to: null, tab: null, docLine: null }),
    ];
    island.renderDiagnostics();
    expect(doc.querySelector('.pg-footer-counts-text')?.textContent).toBe('1 error · 2 warnings');
    expect(doc.querySelector('.pg-footer-counts')?.getAttribute('data-severity')).toBe('error');
    const rows = Array.from(doc.querySelectorAll('.pg-diag .pg-diag-row'));
    expect(rows).toHaveLength(3);
    const cells = (r: unknown) => Array.from((r as { children: ArrayLike<{ className: string; textContent: string; tagName: string }> }).children);
    expect(cells(rows[0]).map((c) => c.className)).toEqual(['pg-diag-glyph', 'pg-diag-pos', 'pg-diag-code', 'pg-diag-msg']);
    expect(cells(rows[0]).map((c) => c.textContent)).toEqual(['', 'main.circ:2:3', 'E001', 'unknown component']);
    expect((rows[0] as unknown as Element).querySelector('.pg-diag-glyph svg') !== null).toBe(true);
    expect(cells(rows[0])[1].tagName).toBe('BUTTON');
    expect((rows[0] as unknown as { dataset: Record<string, string> }).dataset.severity).toBe('error');
    // A placeless row shows its position as text, not as a button.
    expect(cells(rows[2])[1].tagName).toBe('SPAN');
    expect(cells(rows[2])[1].textContent).toMatch(/^<builtin>\/xor\.circ:/);
    // Back to nothing, and the bar follows.
    island.state.mapped = [];
    island.renderDiagnostics();
    expect(doc.querySelector('.pg-diag-none')?.textContent).toBe('No diagnostics.');
    expect(doc.querySelector('.pg-footer-counts')?.getAttribute('data-severity')).toBe('none');
  }));

  test('the console\'s Clear on an empty log is harmless, and Copy says what went', async () => {
    drive((doc) => {
      const click = (sel: string) => (doc.querySelector(sel) as unknown as { click(): void }).click();
      click('.pg-console-btn[data-console="clear"]');
      expect(doc.querySelector('.pg-console-log')?.textContent).toBe('');
      click('.pg-console-btn[data-console="script"]');
    });
    // The clipboard answers in a microtask (or is absent, which is a sentence too).
    await new Promise((r) => setTimeout(r, 0));
    drive((doc) => {
      expect(doc.querySelector('.pg-status')?.textContent).toMatch(/^Clipboard unavailable|^Copied 0 command lines\./);
    });
  });

  test('the bottom panel stays under every view and keeps its drawer across them', () => drive((doc) => {
    type Island = { consoleAppend(lines: readonly string[]): void };
    const island = (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
    const term = doc.querySelector('.pg-term') as unknown as HTMLElement;
    const frame = doc.querySelector('.pg') as unknown as { style: { getPropertyValue(n: string): string } };
    const drawer = doc.querySelector('.pg-drawer') as unknown as { dataset: Record<string, string> };
    const separator = doc.querySelector('.pg-drawer-splitter')!;
    const open = (name: string) => doc.querySelector(`.pg-term-open[data-term="${name}"]`) as unknown as { click(): void };
    const toggle = doc.querySelector('.pg-drawer-close') as unknown as { click(): void };
    (doc.querySelector('.pg-drawer-close') as unknown as HTMLElement).click();

    // Whatever the view, the row is there and shut.
    const view = (name: string) => doc.querySelector(`.pg-view-tab[data-view="${name}"]`) as unknown as { click(): void };
    view('live').click();
    expect(term.hidden).toBe(false);
    expect(term.dataset.open).toBe('false');
    view('schematic').click();
    expect(term.hidden).toBe(false);
    expect(term.hasAttribute('inert')).toBe(false);
    expect(frame.style.getPropertyValue('--pg-term-h')).toBe('');
    open('console').click();
    expect(term.dataset.open).toBe('true');
    toggle.click();
    view('truth').click();
    expect(term.hidden).toBe(false);

    // The line reads the transcript: the last echo and the first reply.
    island.consoleAppend(['> set a 1', 'ok']);
    expect(doc.querySelector('.pg-term-cmd')?.textContent).toBe('set a 1');
    expect(doc.querySelector('.pg-term-reply')?.textContent).toBe('ok');
    island.consoleAppend(['> get out']);
    expect(doc.querySelector('.pg-term-cmd')?.textContent).toBe('get out');
    expect(doc.querySelector('.pg-term-reply')?.textContent).toBe('');

    // Console opens the drawer on the console; the row grows on the frame.
    open('console').click();
    expect(term.dataset.open).toBe('true');
    expect(drawer.dataset.open).toBe('true');
    expect(frame.style.getPropertyValue('--pg-term-h')).toBe('var(--pg-drawer-h, 320px)');
    expect(separator.hasAttribute('hidden')).toBe(false);
    (doc.querySelector('.pg-drawer-close') as unknown as HTMLElement).focus();
    view('schematic').click();
    expect(term.hidden).toBe(false);
    expect(drawer.dataset.open).toBe('true');
    expect(separator.hasAttribute('hidden')).toBe(false);
    expect(frame.style.getPropertyValue('--pg-term-h')).toBe('var(--pg-drawer-h, 320px)');
    view('truth').click();
    expect(term.hidden).toBe(false);
    expect(drawer.dataset.open).toBe('true');
    expect(frame.style.getPropertyValue('--pg-term-h')).toBe('var(--pg-drawer-h, 320px)');
    view('live').click();
    expect(term.hidden).toBe(false);
    expect(drawer.dataset.open).toBe('true');
    // The drawer bar's toggle closes it, and the frame's row goes back.
    toggle.click();
    expect(term.dataset.open).toBe('false');
    expect(frame.style.getPropertyValue('--pg-term-h')).toBe('');
    // The selected tab is the reopen gesture, as on the dock.
    open('console').click();
    expect(term.dataset.open).toBe('true');
    open('console').click();
    expect(term.dataset.open).toBe('false');
    // Memory is inert until the circuit declares one.
    open('memory').click();
    expect(term.dataset.open).toBe('false');
    view('schematic').click();
  }));

  test('the drawer grows on focus, saves its height and closes only after clearing the prompt', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void }; getSession(): Promise<SimSession | null>;
    } }).__playground;
    const drawer = doc.querySelector('.pg-drawer') as unknown as HTMLElement;
    const input = doc.querySelector('.pg-console-in') as unknown as HTMLInputElement;
    const separator = doc.querySelector('.pg-drawer-splitter') as unknown as HTMLElement;
    const close = doc.querySelector('.pg-drawer-close') as unknown as HTMLButtonElement;
    const press = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    try {
      (doc.querySelector('.pg-view-tab[data-view="truth"]') as unknown as HTMLElement).click();
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/half-adder.wasm'))), 'compiled');
      await island.getSession();
      (doc.querySelector('.pg-term-line') as unknown as HTMLElement).focus();
      expect(drawer.dataset.open).toBe('true');
      expect(separator.hidden).toBe(false);
      expect(doc.activeElement === doc.querySelector('.pg-console-in')).toBe(true);
      press(separator, 'ArrowUp');
      window.dispatchEvent(new Event('pagehide'));
      expect(JSON.parse(localStorage.getItem(STORE_KEY)!).drawerHeight).toBe(336);
      input.value = 'set a 1';
      (doc.querySelector('.pg-console-form') as unknown as HTMLElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
      press(input, 'ArrowUp');
      expect(input.value).toBe('set a 1');
      press(input, 'Escape');
      expect(input.value).toBe('');
      expect(drawer.dataset.open).toBe('true');
      press(input, 'ArrowDown');
      expect(input.value).toBe('');
      press(input, 'Escape');
      expect(drawer.dataset.open).toBe('false');
      expect(separator.hidden).toBe(true);
      input.focus();
      expect(drawer.dataset.open).toBe('true');
      close.click();
      expect(drawer.dataset.open).toBe('false');
    } finally {
      close.click();
      island.hooks.onArtifact(null, 'files-changed');
      (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as HTMLElement).click();
    }
  }));

  test('search finds a project in a collapsed group and restores the tree', () => drive((doc) => {
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
    const group = () => doc.querySelector('.pg-switch-group[data-node="examples"]') as unknown as HTMLElement;
    group().click();
    expect(group().getAttribute('aria-expanded')).toBe('false');
    const field = doc.querySelector('.pg-switch-query') as unknown as HTMLInputElement;
    const search = (value: string) => {
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    search('  4-BIT RIPPLE ');
    expect(doc.querySelectorAll('.pg-switch-project')).toHaveLength(1);
    expect(doc.querySelector('.pg-switch-project')?.getAttribute('data-pick')).toBe('example:four-bit-adder');
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(doc.activeElement?.getAttribute('data-node')).toBe('examples');
    search('does not exist');
    expect(doc.querySelectorAll('.pg-switch-row')).toHaveLength(0);
    expect(doc.querySelector('.pg-switch-empty')?.textContent).toBe('No circuits found.');
    search('');
    expect(group().getAttribute('aria-expanded')).toBe('false');
    group().click();
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
  }));

  test('a group collapses and reopens, taking its projects with it', () => drive((doc) => {
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
    const rows = () => Array.from(doc.querySelectorAll('.pg-switch-row'));
    const openGroup = doc.querySelector('.pg-switch-group[data-node="examples"][aria-expanded="true"]') as unknown as
      { click(): void; getAttribute(n: string): string | null };
    const before = rows().length;

    openGroup.click();
    const shut = rows().length;
    // Shutting a group removes its projects — and the open project's files
    // with them — rather than leaving hidden rows the arrow keys could reach.
    expect(shut).toBeLessThan(before);
    expect(doc.querySelector('.pg-switch-group[aria-expanded="true"]')).not.toBe(openGroup);

    openGroup.click();
    expect(rows().length).toBe(before);
    expect(openGroup.getAttribute('aria-expanded')).toBe('true');

    // Still exactly one tab stop after two redraws.
    const stops = rows().filter((r) => (r as unknown as { tabIndex: number }).tabIndex === 0);
    expect(stops).toHaveLength(1);
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
  }));

  test('files are added, switched and deleted from the tree', () => drive((doc) => {
    // Everything here used to live on the strip above the editor. This is the
    // proof that moving it did not quietly drop half of it.
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
    const fileRows = () => Array.from(doc.querySelectorAll('.pg-switch-file'));
    const labelOf = (r: unknown): string =>
      (r as { querySelector(s: string): { textContent: string } | null })
        .querySelector('.pg-switch-label')?.textContent ?? '';
    const click = (el: unknown) => (el as { click(): void }).click();

    expect(fileRows()).toHaveLength(1);
    const firstName = labelOf(fileRows()[0]);

    // The ＋ on the open project row is the add-file control the strip had.
    const add = doc.querySelector('.pg-switch-tools .pg-switch-add');
    expect(add).not.toBeNull();
    click(add);
    expect(fileRows()).toHaveLength(2);

    // The last file is the root, and only it carries the chip.
    const roots = fileRows().filter((r) => (r as unknown as Element).querySelector('.pg-switch-root'));
    expect(roots).toHaveLength(1);
    expect(labelOf(roots[0])).toBe(labelOf(fileRows()[1]));
    // Adding a file selects it, and exactly one row is ever current.
    expect(doc.querySelectorAll('.pg-switch-file[aria-current="true"]')).toHaveLength(1);

    // A new file is inserted BEFORE the root, so the root stays last and the
    // original file is still the one the compiler starts from.
    expect(labelOf(fileRows()[1])).toBe(firstName);
    // Switching files by clicking a row.
    click(fileRows()[1]);
    expect(labelOf(doc.querySelector('.pg-switch-file[aria-current="true"]'))).toBe(firstName);
    expect(doc.querySelector('.pg-switch')?.hasAttribute('hidden')).toBe(true);
    click(doc.querySelector('.pg-crumb'));

    // Delete is two presses, as it was on the strip: the first only arms. The
    // button is named rather than taken by position — a file row carries a
    // rename control too, and "the first action" is not a stable thing to mean.
    const deleteOn = (sel: string) => doc.querySelector(`${sel} .pg-switch-action[aria-label^="Delete"]`);
    click(deleteOn('.pg-switch-file'));
    expect(fileRows()).toHaveLength(2);
    expect(doc.querySelector('.pg-switch-file[data-confirm="true"]')).not.toBeNull();
    // The question is asked in place, under the row, with both answers.
    const box = () => doc.querySelector('.pg-switch-confirm');
    expect(box()?.getAttribute('aria-label')).toMatch(/^Delete .+\?$/);
    expect(Array.from(box()!.querySelectorAll('button'), (b) => b.textContent)).toEqual(['Delete', 'Keep']);
    click(doc.querySelector('.pg-switch-confirm-keep'));
    expect(fileRows()).toHaveLength(2);
    expect(doc.querySelector('.pg-switch-file[data-confirm="true"]') === null).toBe(true);
    expect(box() === null).toBe(true);
    click(deleteOn('.pg-switch-file'));
    click(doc.querySelector('.pg-switch-confirm-delete'));
    expect(fileRows()).toHaveLength(1);
    expect(box() === null).toBe(true);

    // …and the last remaining file refuses to go, so a project always has one.
    click(deleteOn('.pg-switch-file'));
    click(deleteOn('.pg-switch-file'));
    click(doc.querySelector('.pg-crumb'));
    expect(fileRows()).toHaveLength(1);
  }));

  test('a file is renamed from the tree, and a bad name is refused', () => drive((doc) => {
    (doc.querySelector('.pg-crumb') as unknown as HTMLElement).click();
    const fileRows = () => Array.from(doc.querySelectorAll('.pg-switch-file'));
    const labelOf = (r: unknown): string =>
      (r as { querySelector(s: string): { textContent: string } | null })
        .querySelector('.pg-switch-label')?.textContent ?? '';
    const click = (el: unknown) => (el as { click(): void }).click();
    const press = (el: unknown, key: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { KeyboardEvent: new (t: string, o: unknown) => unknown })
          .KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );

    const before = labelOf(fileRows()[0]);
    const renameBtn = doc.querySelector('.pg-switch-file .pg-switch-action[aria-label^="Rename"]');
    expect(renameBtn).not.toBeNull();

    // The label is swapped for an input carrying the current name.
    click(renameBtn);
    let input = doc.querySelector('.pg-switch-file .pg-switch-input') as unknown as
      { value: string; getAttribute(n: string): string | null; blur(): void };
    expect(input).not.toBeNull();
    expect(input.value).toBe(before);

    // A name the marker format cannot represent is refused in place: the input
    // stays, and the reason lands in the tree's error line.
    input.value = 'not a file name!';
    press(doc.querySelector('.pg-switch-file .pg-switch-input'), 'Enter');
    expect(doc.querySelector('.pg-switch-file .pg-switch-input')).not.toBeNull();
    expect(doc.querySelector('.pg-switch-error')?.textContent ?? '').not.toBe('');
    expect(labelOf(fileRows()[0])).toBe('');

    // Escape reverts, leaving the original name and clearing the complaint.
    press(doc.querySelector('.pg-switch-file .pg-switch-input'), 'Escape');
    expect(doc.querySelector('.pg-switch-file .pg-switch-input')).toBeNull();
    expect(labelOf(fileRows()[0])).toBe(before);
    expect(doc.querySelector('.pg-switch-error')?.textContent ?? '').toBe('');

    // A legal name commits, and the row shows it.
    click(doc.querySelector('.pg-switch-file .pg-switch-action[aria-label^="Rename"]'));
    input = doc.querySelector('.pg-switch-file .pg-switch-input') as never;
    input.value = 'renamed.circ';
    press(doc.querySelector('.pg-switch-file .pg-switch-input'), 'Enter');
    expect(doc.querySelector('.pg-switch-file .pg-switch-input')).toBeNull();
    expect(labelOf(fileRows()[0])).toBe('renamed.circ');

    // F2 opens the same editor, so the keyboard path did not go away.
    press(fileRows()[0], 'F2');
    expect(doc.querySelector('.pg-switch-file .pg-switch-input')).not.toBeNull();
    press(doc.querySelector('.pg-switch-file .pg-switch-input'), 'Escape');
    click(doc.querySelector('.pg-crumb'));
    expect(labelOf(fileRows()[0])).toBe('renamed.circ');
  }));

  test('scratch row actions remain keyboard-reachable through rename, duplicate and delete', () => drive((doc) => {
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const current = () => doc.querySelector('.pg-switch-project[aria-current="true"]') as unknown as HTMLElement;
    const press = (target: HTMLElement, key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    click('.pg-crumb');
    const previous = current().dataset.pick!;
    click('.pg-switch-new');
    if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb');
    const tools = () => doc.querySelector('.pg-switch-tools') as unknown as HTMLElement;
    const id = current().dataset.pick!;
    expect(id.startsWith('scratch:')).toBe(true);
    const name = current().querySelector('.pg-switch-label')!.textContent!;
    current().focus();
    expect(tools().querySelector<HTMLButtonElement>('.pg-switch-action')!.tabIndex).toBe(0);
    press(current(), 'F2');
    const rename = doc.querySelector('.pg-switch-input') as unknown as HTMLInputElement;
    const shortcut = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    rename.dispatchEvent(shortcut);
    expect(shortcut.defaultPrevented).toBe(false);
    expect(doc.activeElement === doc.querySelector('.pg-switch-input')).toBe(true);
    rename.value = 'Keyboard project';
    press(rename, 'Enter');
    expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe('Keyboard project');
    const duplicate = tools().querySelector<HTMLButtonElement>('[aria-label^="Duplicate"]')!;
    duplicate.focus();
    expect(press(duplicate, 'Enter').defaultPrevented).toBe(false);
    duplicate.click();
    const duplicateId = current().dataset.pick!;
    expect(duplicateId).not.toBe(id);
    expect(current().querySelector('.pg-switch-label')?.textContent).toBe('Keyboard project 2');
    tools().querySelector<HTMLButtonElement>('[aria-label^="Delete"]')!.click();
    expect(tools().querySelector('[data-confirm="true"]')).not.toBeNull();
    expect(doc.querySelector('.pg-switch-confirm-keep') === null).toBe(false);
    tools().querySelector<HTMLButtonElement>('[aria-label^="Delete"]')!.click();
    expect(doc.querySelector(`.pg-switch-project[data-pick="${duplicateId}"]`)).toBeNull();
    click(`.pg-switch-project[data-pick="${id}"]`);
    click('.pg-crumb');
    press(current(), 'F2');
    const restoreName = doc.querySelector('.pg-switch-input') as unknown as HTMLInputElement;
    restoreName.value = name;
    press(restoreName, 'Enter');
    tools().querySelector<HTMLButtonElement>('[aria-label^="Delete"]')!.click();
    tools().querySelector<HTMLButtonElement>('[aria-label^="Delete"]')!.click();
    click(`.pg-switch-project[data-pick="${previous}"]`);
    if (!doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb');
  }));

  test('Import .circ keeps the source, numbers duplicate names and refuses failed reads', async () => driveAsync(async (doc) => {
    const DiskFile = lastWindow!.File;
    const popup = doc.querySelector('.pg-switch') as unknown as HTMLElement;
    const picker = doc.querySelector('.pg-switch-picker') as unknown as HTMLInputElement;
    const button = doc.querySelector('.pg-switch-import') as unknown as HTMLButtonElement;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const open = () => { if (popup.hidden) click('.pg-crumb'); };
    const activeId = () => doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    const previous = activeId();
    const added: string[] = [];
    const source = '// blink from disk\ninput a\noutput out(in=a)\n';
    const pick = (file: unknown) => {
      open();
      Object.defineProperty(picker, 'files', { configurable: true, value: file ? [file] : [] });
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const settled = async () => {
      for (let i = 0; i < 100 && picker.disabled; i++) await new Promise((r) => setTimeout(r, 1));
      expect(picker.disabled).toBe(false);
      expect(button.disabled).toBe(false);
      expect(picker.value).toBe('');
    };
    expect(picker.accept).toBe('.circ');
    expect(picker.multiple).toBe(false);
    for (const name of ['blink', 'blink 2']) {
      pick(new DiskFile([source], 'blink.circ'));
      expect(button.disabled).toBe(true);
      await settled();
      added.push(activeId());
      expect(activeId().startsWith('scratch:')).toBe(true);
      expect(doc.querySelector('.pg-crumb-group')?.textContent).toBe('Mine /');
      expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe(name);
      expect(popup.hidden).toBe(true);
      expect(doc.querySelector('.pg-status')?.textContent).toBe('Imported blink.circ.');
      const island = (doc.querySelector('.pg') as unknown as { __playground: { state: { tabs: { files: { body: string }[] } } } }).__playground;
      expect(island.state.tabs.files[0].body).toBe(source);
    }
    const beforeRefusal = activeId();
    pick(new DiskFile(['é'.repeat(MAX_SOURCE_BYTES / 2) + 'x'], 'big.circ'));
    await settled();
    expect(activeId()).toBe(beforeRefusal);
    expect(doc.querySelector('.pg-status')?.textContent).toBe('Could not import big: each circuit must fit in 32 KiB.');
    const unreadable = new DiskFile([], 'lost.circ');
    Object.defineProperty(unreadable, 'text', { value: async () => { throw new Error('read failed'); } });
    pick(unreadable);
    await settled();
    expect(doc.querySelector('.pg-status')?.textContent).toBe('Could not read lost.circ.');
    expect(activeId()).toBe(beforeRefusal);
    pick(null);
    expect(picker.disabled).toBe(false);
    let release!: (value: string) => void;
    const slow = new DiskFile([], 'slow.circ');
    Object.defineProperty(slow, 'text', { value: () => new Promise<string>((resolve) => { release = resolve; }) });
    pick(slow);
    pick(new DiskFile([source], 'ignored.circ'));
    release(source);
    await settled();
    added.push(activeId());
    expect(doc.querySelector('.pg-crumb-name')?.textContent).toBe('slow');
    await new Promise((r) => setTimeout(r, 550));
    const saved = JSON.parse(lastWindow!.localStorage.getItem(STORE_KEY)!);
    expect(saved.scratch.filter((p: { id: string }) => added.includes(p.id)).map((p: { source: string }) => p.source)).toEqual([source, source, source]);
    expect(saved.scratch.some((p: { name: string }) => ['big', 'lost', 'ignored'].includes(p.name))).toBe(false);
    open();
    for (const id of added) {
      // The open project's tools sit under its row; any other's are on it.
      const onRow = `.pg-switch-project[data-pick="${id}"] .pg-switch-action[aria-label^="Delete"]`;
      const selector = doc.querySelector(onRow) ? onRow : '.pg-switch-tools .pg-switch-action[aria-label^="Delete"]';
      click(selector); click(selector);
    }
    click(`.pg-switch-project[data-pick="${previous}"]`);
    if (!popup.hidden) click('.pg-crumb');
  }));

  test('the memory grid refuses a bad word without closing, and Load image opens', () => drive((doc) => {
    (doc.querySelector('.pg-view-tab[data-view="truth"]') as unknown as HTMLElement).click();
    // The panel exists only once an analysis reports a memory, and no headless
    // harness can run the worker that produces one — so the island's own seam
    // is handed a minimal analysis declaring `rom code[8, 4]`.
    const island = (doc.querySelector('.pg') as unknown as {
      __playground: { state: Record<string, unknown>; renderMemory(): void };
    }).__playground;
    const files = (island.state.tabs as { files: { name: string }[] }).files;
    const rootName = files[files.length - 1].name;
    island.state.analysis = {
      files: [{ file_id: 0, path: `/playground/${rootName}` }],
      diagnostics: [],
      symbols: [{ file_id: 0, kind: 'rom', name: 'code', width: 8, addr_width: 4, range: {} }],
      references: [],
    };
    island.renderMemory();

    (doc.querySelector('.pg-term-mem') as unknown as HTMLElement).click();

    const click = (el: unknown) => (el as { click(): void }).click();
    const press = (el: unknown, key: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { KeyboardEvent: new (t: string, o: unknown) => unknown })
          .KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    const fire = (el: unknown, type: string) =>
      (el as { dispatchEvent(e: unknown): void }).dispatchEvent(
        new (globalThis as unknown as { Event: new (t: string, o: unknown) => unknown })
          .Event(type, { bubbles: true }),
      );
    const cells = () => Array.from(doc.querySelectorAll('.pg-mem-cell'));
    const errorLine = () => doc.querySelector('.pg-mem-error')?.textContent ?? '';

    // The tab is no longer hidden, and the grid is the memory's exact size.
    expect(doc.querySelector('.pg-bench-section[data-bench="memory"]')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-bench-tab[data-bench-tab="memory"]')?.hasAttribute('hidden')).toBe(false);
    expect(doc.querySelector('.pg-drawer-mem')?.hasAttribute('hidden')).toBe(false);
    expect(cells()).toHaveLength(16);
    expect(Array.from(doc.querySelectorAll('.pg-mem-table thead th'), (h) => h.textContent)).toEqual(['addr', '+0', '+1', '+2', '+3', '+4', '+5', '+6', '+7']);
    expect(Array.from(doc.querySelectorAll('.pg-mem-table tbody .pg-mem-addr'), (h) => h.textContent)).toEqual(['0', '8']);
    // Nothing runs in this harness, so the image can be edited but not saved.
    expect((doc.querySelector('.pg-mem-save') as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(cells().every((c) => (c as unknown as { textContent: string }).textContent === '?')).toBe(true);

    // Open a cell.
    const cell = cells()[0] as unknown as { dispatchEvent(e: unknown): void };
    fire(cell, 'dblclick');
    expect(doc.querySelector('.pg-mem-cell[data-editing="true"]')).not.toBeNull();
    const input = () => doc.querySelector('.pg-mem-input') as unknown as
      { value: string; maxLength: number; getAttribute(n: string): string | null } | null;
    expect(input()).not.toBeNull();

    // Characters that cannot begin any legal word never land.
    const box = input()!;
    box.value = 'zqg!';
    fire(doc.querySelector('.pg-mem-input'), 'input');
    expect(input()!.value).toBe('');

    // The shipped default value format is binary, so nine binary digits is the
    // overflow case for an eight-bit word. A word too wide is refused IN
    // PLACE: the editor stays open holding what was typed, and the reason
    // appears under the grid rather than in the status bar at the page foot.
    box.value = '100000000';
    press(doc.querySelector('.pg-mem-input'), 'Enter');
    expect(input()).not.toBeNull();
    expect(input()!.value).toBe('100000000');
    expect(input()!.getAttribute('aria-invalid')).toBe('true');
    expect(errorLine()).toContain('255');

    // Typing again is the reader answering the complaint, so it clears.
    box.value = '11111111';
    fire(doc.querySelector('.pg-mem-input'), 'input');
    expect(input()!.getAttribute('aria-invalid')).toBe('false');
    expect(errorLine()).toBe('');

    // …and a legal word commits and closes.
    press(doc.querySelector('.pg-mem-input'), 'Enter');
    expect(doc.querySelector('.pg-mem-input')).toBeNull();
    expect((cells()[0] as unknown as { textContent: string }).textContent).toBe('11111111');

    // "Load image" actually opens the hex box and the file picker. It did
    // nothing before: a checkbox is an INPUT, and the panel's own guard against
    // redrawing a field being typed into swallowed the redraw.
    expect(doc.querySelector('.pg-mem-hex')).toBeNull();
    const toggle = doc.querySelector('.pg-mem-load') as unknown as HTMLButtonElement;
    expect(toggle.textContent).toBe('Load…');
    expect(doc.querySelector('.pg-mem-shape')?.textContent).toBe('rom[8,4] · 16 words');
    expect(Array.from(doc.querySelectorAll('.pg-mem-buttons [data-mem]'), (b) => b.getAttribute('data-mem'))).toEqual(['load', 'save', 'clear', 'jump', 'refresh']);
    // Jump… opens an address field under the buttons; nothing sits in the pager.
    expect(doc.querySelector('.pg-mem-jumprow')).toBeNull();
    (doc.querySelector('.pg-mem-buttons [data-mem="jump"]') as unknown as { click(): void }).click();
    expect(doc.querySelector('.pg-mem-jumprow .pg-mem-jump')).not.toBeNull();
    (doc.querySelector('.pg-mem-buttons [data-mem="jump"]') as unknown as { click(): void }).click();
    expect(doc.querySelector('.pg-mem-jumprow')).toBeNull();
    // Focused and clicked, not just `checked = true`: a real click focuses the
    // box, and the focus is the whole bug. Setting the property from outside
    // leaves the document focused elsewhere and the defect cannot reproduce.
    toggle.focus();
    toggle.click();
    expect(doc.querySelector('.pg-mem-load')?.getAttribute('aria-expanded')).toBe('true');
    expect(doc.querySelector('.pg-mem-hex')).not.toBeNull();
    expect(doc.querySelector('.pg-rom-box')).not.toBeNull();
    expect(doc.querySelector('.pg-mem-file')?.getAttribute('type')).toBe('file');
    // The hex reflects the word just written through the grid.
    expect((doc.querySelector('.pg-rom-box') as unknown as { value: string }).value).toBe('ff');

    // Unticking closes it again.
    (doc.querySelector('.pg-mem-load') as unknown as HTMLButtonElement).focus();
    (doc.querySelector('.pg-mem-load') as unknown as HTMLButtonElement).click();
    expect(doc.querySelector('.pg-mem-hex')).toBeNull();
    (doc.querySelector('.pg-mem-base input[value="hex"]') as unknown as HTMLInputElement).click();
    expect(cells()[0].textContent).toBe('ff');
    expect((doc.querySelector('.pg-data-base input[value="hex"]') as unknown as HTMLInputElement).checked).toBe(true);
    (doc.querySelector('.pg-data-btn') as unknown as HTMLButtonElement).click();
    (doc.querySelector('.pg-data-base input[value="binary"]') as unknown as HTMLInputElement).click();
    expect(cells()[0].textContent).toBe('11111111');
    expect((doc.querySelector('.pg-mem-base input[value="binary"]') as unknown as HTMLInputElement).checked).toBe(true);
    (doc.querySelector('.pg-data-btn') as unknown as HTMLButtonElement).click();
    (doc.querySelector('.pg-drawer-close') as unknown as HTMLElement).click();
    (doc.querySelector('.pg-view-tab[data-view="schematic"]') as unknown as HTMLElement).click();
  }));

  test('Download follows the artifact, and saves it under the project\'s name', async () => {
    // No harness can run the worker that builds an artifact, so the island's
    // state is handed one directly and its refresh seam is called, the way
    // the compile reply does.
    type Island = {
      state: { artifact: unknown; stale: boolean };
      refreshActions(): void;
      setStale(stale: boolean): void;
    };
    const saved: { name: string; href: string }[] = [];
    const island = drive((doc) => {
      const button = doc.querySelector('.pg-download') as unknown as { disabled: boolean; title: string };
      expect(button.disabled).toBe(true);
      expect(button.title).toBe('Compile a circuit first');
      expect(doc.querySelector('.pg-download .pg-action-label')?.textContent).toBe('Download');
      expect(doc.querySelector('.pg-download .pg-action-meta')?.textContent).toBe('');
      // The anchor the click creates is caught here, before happy-dom tries
      // to navigate to a blob: URL.
      doc.addEventListener('click', (e) => {
        const t = (e as { target: { tagName?: string; download?: string; href?: string } }).target;
        if (t.tagName === 'A' && t.download) {
          saved.push({ name: t.download, href: t.href ?? '' });
          (e as { preventDefault(): void }).preventDefault();
        }
      }, true);
      return (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
    });

    island.state.artifact = { bytes: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), hash: 7, size: 8 };
    island.state.stale = false;
    island.refreshActions();
    drive((doc) => {
      const button = doc.querySelector('.pg-download') as unknown as { disabled: boolean; title: string; click(): void; hasAttribute(n: string): boolean };
      expect(button.disabled).toBe(false);
      expect(button.title).toMatch(/^Download [a-z0-9-]+\.wasm \(8 B\)$/);
      // The button says what it would save, and how big it is.
      expect(doc.querySelector('.pg-download .pg-action-label')?.textContent).toMatch(/^[a-z0-9-]+\.wasm$/);
      expect(doc.querySelector('.pg-download .pg-action-meta')?.textContent).toBe('8 B');
      expect(button.hasAttribute('data-stale')).toBe(false);
      button.click();
      expect(saved).toHaveLength(1);
      expect(saved[0].name).toMatch(/^[a-z0-9-]+\.wasm$/);
      expect(saved[0].href.startsWith('blob:')).toBe(true);
      expect(doc.querySelector('.pg-status')?.textContent).toMatch(/^Saved [a-z0-9-]+\.wasm \(8 B\)\.$/);
      expect(doc.querySelector('.pg-download')?.getAttribute('data-state')).toBe('done');
      // The anchor was a means, not a leftover.
      expect(doc.querySelector('.pg-nav a[download]')).toBeNull();
    });

    // A build the source has moved past is still offered, and says so. This
    // goes through the island's own setStale, the path the compile reply
    // takes, so a refresh dropped from it fails here.
    island.setStale(true);
    drive((doc) => {
      const button = doc.querySelector('.pg-download') as unknown as { disabled: boolean; title: string; hasAttribute(n: string): boolean };
      expect(button.disabled).toBe(false);
      expect(button.hasAttribute('data-stale')).toBe(true);
      expect(button.title).toContain('the source has changed');
    });

    // And no build is no button.
    island.state.artifact = null;
    island.setStale(false);
    drive((doc) => {
      expect((doc.querySelector('.pg-download') as unknown as { disabled: boolean }).disabled).toBe(true);
    });
  });

  test('Share copies a link and says so on the button and in the status line', async () => {
    const written: string[] = [];
    await driveAsync(async (doc) => {
      // The test shares a project of its own, so the link depends on nothing
      // an earlier test left behind: no kept image, and a known source.
      const source = 'input a\noutput q(in = a)\n';
      const previous = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
      const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
      const expanded = (selector: string) => doc.querySelector(selector)!.getAttribute('aria-expanded') === 'true';
      const open = () => { if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb'); };
      // happy-dom's clipboard is a stub; record what the island hands it.
      const nav = globalThis.navigator as unknown as { clipboard?: { writeText(t: string): Promise<void> } };
      const savedClipboard = Object.getOwnPropertyDescriptor(nav, 'clipboard');
      Object.defineProperty(nav, 'clipboard', {
        configurable: true,
        value: { writeText: async (t: string) => { written.push(t); } },
      });
      try {
        open();
        const DiskFile = lastWindow!.File;
        const projects = doc.querySelector('.pg-switch-picker') as unknown as HTMLInputElement;
        Object.defineProperty(projects, 'files', { configurable: true, value: [new DiskFile([source], 'share-project.circ')] });
        projects.dispatchEvent(new Event('change', { bubbles: true }));
        for (let i = 0; i < 100 && projects.disabled; i++) await new Promise((r) => setTimeout(r, 1));
        expect(doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')).not.toBe(previous);

        // Nothing open on the Live tab: the link is the link it always was.
        click('.pg-view-tab[data-view="live"]');
        if (expanded('.pg-data-btn')) click('.pg-data-btn');
        if (expanded('.pg-clock-btn')) click('.pg-clock-btn');
        if (expanded('.pg-term-open')) click('.pg-drawer-close');
        click('.pg-share');
        // The handler is async — an encode through a CompressionStream and the
        // clipboard write — so the globals have to outlive the click.
        await new Promise((r) => setTimeout(r, 100));
        expect(written).toHaveLength(1);
        // Source alone: a project with no image makes a link with no image key.
        expect(written[0]).toMatch(/#src0?=[A-Za-z0-9_-]+$/);
        const hash = new URL(written[0]).hash;
        expect(await decodeShare(hash, webStreamsCodec())).toMatchObject({ ok: true, source });
        expect(await decodeShareImages(hash, webStreamsCodec())).toEqual({ ok: false, reason: 'no-key' });
        expect(doc.querySelector('.pg-status')?.textContent).toBe(`Link copied (${hash.slice(hash.indexOf('=') + 1).length} characters).`);

        // With the Data panel open the same source makes a link that says so,
        // and the count on the status line is the count the cap is held to.
        click('.pg-data-btn');
        for (let i = 0; i < 100 && (doc.querySelector('.pg-share') as unknown as { disabled: boolean }).disabled; i++) await new Promise((r) => setTimeout(r, 1));
        click('.pg-share');
        await new Promise((r) => setTimeout(r, 100));
        expect(written).toHaveLength(2);
        const baseValue = (doc.querySelector('.pg-data-base input:checked') as unknown as HTMLInputElement).value as 'hex' | 'binary' | 'decimal';
        const tail = `live,data,${{ hex: 'hex', binary: 'bin', decimal: 'dec' }[baseValue]}`;
        expect(written[1]).toBe(`${written[0]}&ui=${tail}`);
        const withPanels = readHash(new URL(written[1]).hash);
        expect(decodeShareUi(withPanels.ui)).toEqual({ view: 'live', data: true, base: baseValue });
        expect(doc.querySelector('.pg-status')?.textContent).toBe(`Link copied (${withPanels.src!.payload.length + tail.length} characters).`);

        click('.pg-data-btn');
        expect(doc.querySelector('.pg-share')?.getAttribute('data-state')).toBe('done');
        expect(doc.querySelector('.pg-share .pg-action-label')?.textContent).toBe('Copied');
        expect((doc.querySelector('.pg-share') as unknown as { disabled: boolean }).disabled).toBe(false);
      } finally {
        if (savedClipboard) Object.defineProperty(nav, 'clipboard', savedClipboard); else delete nav.clipboard;
        open(); click(`.pg-switch-project[data-pick="${previous}"]`);
      }
    });
  });

  test('a link\'s panels open as their buttons would, and the clock stays stopped', async () => driveAsync(async (doc) => {
    type Island = {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<unknown>;
      restoreShareUi(value: string): void;
      shareUi(): unknown;
      clockState(): { open: boolean; pin: string | null; hz: number; running: boolean };
      dataPanelState(): { open: boolean };
    };
    const island = (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const expanded = (selector: string) => doc.querySelector(selector)!.getAttribute('aria-expanded') === 'true';
    const view = () => doc.querySelector('.pg-view-tab[aria-selected="true"]')!.getAttribute('data-view');
    const drawer = doc.querySelector('.pg-drawer') as unknown as { dataset: Record<string, string> };
    const settle = async () => { await island.getSession(); await new Promise((r) => setTimeout(r, 20)); };
    try {
      // A full adder: three one-bit inputs a clock could drive, none of them
      // named like a clock, so the panel's own pick is the first.
      island.hooks.onArtifact(new Uint8Array(readFileSync(resolve(SITE, 'public/wasm/full-adder.wasm'))), 'compiled');
      await settle();
      click('.pg-view-tab[data-view="live"]');
      if (expanded('.pg-data-btn')) click('.pg-data-btn');
      if (expanded('.pg-clock-btn')) click('.pg-clock-btn');
      if (drawer.dataset.open === 'true') click('.pg-drawer-close');
      const closed = { view: 'live', data: false, clock: false, drawer: false };
      expect(island.shareUi()).toEqual(closed);

      // No panel state, and panel state that says nothing: the page as it was.
      for (const value of ['', 'bogus', 'hz:999999,pin:9,DATA', '%']) {
        island.restoreShareUi(value);
        expect(island.shareUi()).toEqual(closed);
      }

      // Data, and it is saved as a click on the button saves it.
      const base = () => (doc.querySelector('.pg-data-base input:checked') as unknown as HTMLInputElement).value;
      const originalBase = base();
      island.restoreShareUi('data');
      expect(base()).toBe(originalBase);
      expect(expanded('.pg-data-btn')).toBe(true);
      expect(doc.querySelector('.pg-data-card')!.hasAttribute('hidden')).toBe(false);
      expect(island.dataPanelState().open).toBe(true);

      // The value base is the panel's own radio, pressed; a base it does not
      // have changes nothing.
      for (const [token, value] of [['dec', 'decimal'], ['hex', 'hex'], ['bin', 'binary']]) {
        island.restoreShareUi(token);
        expect(base()).toBe(value);
        expect((island.shareUi() as { base: string }).base).toBe(value);
      }
      island.restoreShareUi('octal,DEC');
      expect(base()).toBe('binary');
      island.restoreShareUi({ hex: 'hex', binary: 'bin', decimal: 'dec' }[originalBase as 'hex']);
      expect(base()).toBe(originalBase);

      // The Clock panel alone keeps the panel's own pin and frequency.
      island.restoreShareUi('clock');
      await settle();
      expect(expanded('.pg-clock-btn')).toBe(true);
      expect(doc.querySelector('.pg-clock-card')!.hasAttribute('hidden')).toBe(false);
      expect(island.clockState()).toEqual({ open: true, pin: 'a', hz: 1, running: false });

      // A pin and a frequency are settings: the panel shows them and waits.
      click('.pg-clock-btn');
      island.restoreShareUi('clock,pin:cin,hz:200');
      await settle();
      expect(island.clockState()).toEqual({ open: true, pin: 'cin', hz: 200, running: false });
      expect((doc.querySelector('.pg-clock-pin') as unknown as HTMLSelectElement).value).toBe('cin');
      expect((doc.querySelector('.pg-clock-hz') as unknown as HTMLInputElement).value).toBe('200');
      expect(doc.querySelector('.pg-clock-run')!.textContent!.trim()).toBe('Start');

      // A pin the circuit does not have and a frequency out of range change nothing.
      island.restoreShareUi('pin:nope,hz:200000,hz:0');
      await settle();
      expect(island.clockState()).toEqual({ open: true, pin: 'cin', hz: 200, running: false });

      // The drawer, and the tab; the panel opens under Schematic as under any view.
      island.restoreShareUi('drawer');
      expect(drawer.dataset.open).toBe('true');
      click('.pg-drawer-close');
      island.restoreShareUi('schematic,drawer');
      expect(view()).toBe('schematic');
      expect(drawer.dataset.open).toBe('true');
      click('.pg-drawer-close');
      island.restoreShareUi('live,drawer');
      expect(view()).toBe('live');
      expect(drawer.dataset.open).toBe('true');

      // A link opens panels and closes none.
      island.restoreShareUi('live');
      expect(island.shareUi()).toEqual({ view: 'live', data: true, base: originalBase, clock: true, pin: 'cin', hz: 200, drawer: true });
      expect(island.clockState().running).toBe(false);
    } finally {
      if (expanded('.pg-clock-btn')) click('.pg-clock-btn');
      if (expanded('.pg-data-btn')) click('.pg-data-btn');
      if (drawer.dataset.open === 'true') click('.pg-drawer-close');
      click('.pg-view-tab[data-view="live"]');
    }
  }));

  test('a link\'s engine runs its own project and leaves the stored setting alone', async () => driveAsync(async (doc) => {
    type Island = {
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      getSession(): Promise<unknown>;
      restoreShareUi(value: string): void;
      shareUi(): { engine?: string };
      clockState(): { hz: number };
      engineState(): { inUse: string; stored: string; session: string | null };
    };
    const island = (doc.querySelector('.pg') as unknown as { __playground: Island }).__playground;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const checked = (id: string) => (doc.querySelector(id) as unknown as HTMLInputElement).checked;
    const note = () => doc.querySelector('.pg-engine-link-note')!.hasAttribute('hidden');
    const storedEngine = () => JSON.parse(lastWindow!.localStorage.getItem(STORE_KEY) ?? '{}').settings?.engine ?? 'event';
    const settle = async () => { await island.getSession(); await new Promise((r) => setTimeout(r, 20)); };
    const pick = (id: string) => { if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb'); click(`.pg-switch-project[data-pick="${id}"]`); };
    const home = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    // An artifact of this build: only those carry the compiled engine's program.
    const lib = await instantiateLibcirc(readFileSync(resolve(SITE, 'public/wasm/libcirc.wasm')));
    const built = callOp(lib, 'compile', { root: '/playground/main.circ', files: { '/playground/main.circ': 'input a, b\nand g(a = a, b = b)\noutput q(in = g.out)\n' } });
    expect(built.status).toBe(0);
    try {
      island.hooks.onArtifact(built.bytes, 'compiled');
      await settle();
      expect(island.engineState()).toEqual({ inUse: 'event', stored: 'event', session: 'event' });

      // An engine nobody ships, or one spelled wrongly, is no choice at all.
      for (const value of ['fast', 'Compiled', 'engine:compiled', 'compiled2', '%']) {
        island.restoreShareUi(value);
        await settle();
        expect(island.engineState()).toEqual({ inUse: 'event', stored: 'event', session: 'event' });
      }
      expect(note()).toBe(true);

      // The link's engine: this project's session runs on it, the radios and
      // a note say so, and the reader's stored setting has not moved.
      island.restoreShareUi('compiled');
      await settle();
      expect(island.engineState()).toEqual({ inUse: 'compiled', stored: 'event', session: 'compiled' });
      expect(storedEngine()).toBe('event');
      expect(checked('#pg-engine-compiled')).toBe(true);
      expect(note()).toBe(false);
      expect(island.shareUi().engine).toBe('compiled');
      // Its clock may be set above the event engine's 10 kHz.
      island.restoreShareUi('hz:50000');
      expect(island.clockState().hz).toBe(50000);

      // Another setting changing does not disturb it.
      click('#pg-compiler-warn-as-error');
      click('#pg-compiler-warn-as-error');
      expect(island.engineState().inUse).toBe('compiled');
      expect(checked('#pg-engine-compiled')).toBe(true);
      expect(storedEngine()).toBe('event');

      // Any other project is on the reader's own engine, and coming back to
      // the one the link opened finds the link's again.
      pick('example:half-adder');
      expect(island.engineState().inUse).toBe('event');
      expect(checked('#pg-engine-event')).toBe(true);
      expect(note()).toBe(true);
      pick(home);
      expect(island.engineState().inUse).toBe('compiled');

      // A choice in the settings is the reader's own and ends the link's.
      click('#pg-engine-event');
      await settle();
      expect(island.engineState().inUse).toBe('event');
      expect(note()).toBe(true);
      expect(storedEngine()).toBe('event');
      // Back on the event engine the clock's setting comes down to its range.
      expect(island.clockState().hz).toBe(10000);
      expect(island.shareUi().engine).toBeUndefined();
    } finally {
      island.restoreShareUi('event');
      island.restoreShareUi('hz:1');
    }
  }));

  test('Connect agent copies browser instructions and offers multiline fallback', async () => {
    await driveAsync(async (doc) => {
      const nav = globalThis.navigator;
      const saved = Object.getOwnPropertyDescriptor(nav, 'clipboard');
      const button = doc.querySelector('.pg-connect-agent') as unknown as HTMLButtonElement;
      const indicatorBefore = doc.querySelector('.pg-agent-activity')!.textContent;
      let copied = '';
      try {
        Object.defineProperty(nav, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(copied).toContain('native page-provided WebMCP');
        expect(copied).toContain("window.circPlayground.callTool('circ_get_status', {})");
        expect(copied).toMatch(/#src0?=[A-Za-z0-9_-]+/);
        expect(copied).toContain('Ask what I want to do before further edits');
        expect(button.disabled).toBe(false);
        expect(doc.querySelector('.pg-status')?.textContent).toContain('paste it into your agent chat');
        expect(doc.querySelector('.pg-agent-activity')?.textContent).toBe(indicatorBefore);

        Object.defineProperty(nav, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard denied'); } } });
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const fallback = doc.querySelector('textarea.pg-connect-fallback') as unknown as HTMLTextAreaElement | null;
        expect(fallback?.value).toBe(copied);
        expect(fallback?.readOnly).toBe(true);
        expect(fallback?.selectionEnd).toBe(copied.length);
        expect(button.disabled).toBe(false);
        fallback?.blur();
        expect(doc.querySelector('.pg-connect-fallback')).toBeNull();
      } finally {
        if (saved) Object.defineProperty(nav, 'clipboard', saved);
        else Reflect.deleteProperty(nav, 'clipboard');
      }
    });
  });

  test('every canvas that asks to auto-run is watched, and nothing else is', async () => {
    FakeIntersectionObserver.instances.length = 0;
    const { doc, errors } = await runIsland('gallery', 'LiveCanvas.astro');
    expect(errors).toEqual([]);

    // One observer for the page, watching every opted-in card and nothing else.
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const watcher = FakeIntersectionObserver.instances[0];
    const cards = Array.from(doc.querySelectorAll('.lc[data-circ-autorun]'));
    expect(cards.length).toBeGreaterThan(1);
    // Compared by artifact name rather than by node. A failed `toEqual` on
    // happy-dom elements makes bun serialise fourteen DOM trees to build its
    // diff, and the run never finishes — a test whose failure mode is a hang
    // is worse than no test.
    const nameOf = (el: unknown) =>
      (el as { getAttribute(n: string): string | null }).getAttribute('data-circ-wasm');
    expect(watcher.observed.map(nameOf)).toEqual(cards.map(nameOf));
    // Started before the card is actually on screen, so a steady scroll meets
    // a running circuit rather than a spinner.
    expect((watcher.options as { rootMargin: string }).rootMargin).toContain('200px');

    // A card reported on screen is let go at once: this is a one-shot, not a
    // visibility toggle, because tearing a circuit down on scroll would throw
    // away whatever the reader had clocked into it.
    //
    // The target is a bare element rather than a card. `mount` returns before
    // it imports anything when the container holds no launch button, and
    // letting it get as far as the real renderer hangs this harness — there is
    // no network here, and the import never settles.
    const stub = doc.createElement('div');
    stub.setAttribute('data-circ-wasm', 'stub.wasm');
    watcher.intersect(stub);
    expect(watcher.unobserved.map(nameOf)).toEqual(['stub.wasm']);

    // The landing page renders the same component and opts its hero in too, so
    // the flag is a per-canvas decision rather than a page-shaped one. What
    // the observer must never do is watch a canvas that did NOT ask.
    const landing = readFileSync(resolve(DIST, 'index.html'), 'utf8');
    expect(landing).toContain('class="lc"');
    expect(landing).toContain('data-circ-autorun');
    const landingWindow = new Window();
    landingWindow.document.write(landing);
    const landingDoc = landingWindow.document;
    const heroCards = landingDoc.querySelectorAll('.home-hero .lc');
    expect(heroCards).toHaveLength(1);
    expect(heroCards[0].getAttribute('data-circ-fit')).toBe('parent');
    expect(heroCards[0].hasAttribute('data-circ-values')).toBe(true);
    expect(heroCards[0].hasAttribute('data-circ-autorun')).toBe(true);
    expect(heroCards[0].querySelectorAll('.lc-source .line')).toHaveLength(7);
    expect(heroCards[0].querySelector('.lc-pins')?.textContent).toBe('');
    expect(landingDoc.querySelector('h1')?.textContent).toBe('Logic circuits, written down.');
    expect(landingDoc.querySelector('.home-tagline')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'A small language for building and simulating logic circuits, made for people learning how computers work.',
    );
    expect(Array.from(landingDoc.querySelectorAll('main > section')).map(el =>
      el.classList.contains('home-hero') ? 'hero' : el.classList.contains('home-lang') ? 'language' : el.classList.contains('home-gallery') ? 'gallery' : el.classList.contains('home-install') ? 'install' : 'preview',
    )).toEqual(['hero', 'language', 'preview', 'gallery', 'install']);
    expect(landingDoc.querySelector('.home-install-h2')?.textContent).toBe('Run it on your own machine.');
    expect(landingDoc.querySelector('.home-install-platforms')?.textContent).toBe('Linux · macOS · Windows · GPL v3');
    expect(landingDoc.querySelector('.home-install .install-line')?.getAttribute('href')).toEndWith('/download');
    expect(landingDoc.querySelector('.home-install .install-line')?.textContent).toStartWith('↓ Download circ-compile');
    expect(landingDoc.querySelector('.lineage')).toBeNull();
    expect(landingDoc.querySelectorAll('.lc[data-circ-autorun]')).toHaveLength(4);
    const thumbnails = Array.from(landingDoc.querySelectorAll('[data-circ-thumbnail]'));
    expect(thumbnails).toHaveLength(3);
    for (const [i, slug] of ['two-bit-adder', 'four-bit-adder', 'rom-lookup'].entries()) {
      expect(thumbnails[i].getAttribute('data-circ-wasm')).toEndWith(`${slug}.wasm`);
      expect(thumbnails[i].closest('a')?.getAttribute('href')).toEndWith(`#${slug}`);
      expect(thumbnails[i].querySelector('.lc-header, button')).toBeNull();
    }
    expect(Array.from(landingDoc.querySelectorAll('.home-tile-meta')).map(el => el.textContent)).toEqual(['2 in · 2 out', '2 in · 2 out', '1 in · 1 out · 16 words']);
    expect(landingDoc.querySelector('.landing-prose')).toBeNull();
    expect(Array.from(landingDoc.querySelectorAll('.home-vocab-key')).map(el => el.textContent)).toEqual(['primitives', 'macros', 'signals', 'files']);
    expect(landingDoc.querySelectorAll('.home-step')).toHaveLength(3);
    expect(landingDoc.querySelectorAll('.home-preview .cp')).toHaveLength(1);
    expect(Array.from(landingDoc.querySelectorAll('.home-status-row span')).map(el => el.textContent)).toEqual(['source', 'circ-compile --preview']);
    expect(landingDoc.querySelector('.home-preview-link')?.getAttribute('href')).toEndWith('#pick=example:half-adder');
    landingWindow.close();
    const optedOut = Array.from(doc.querySelectorAll('.lc:not([data-circ-autorun])'));
    expect(watcher.observed).toHaveLength(cards.length);
    for (const el of optedOut) expect(watcher.observed).not.toContain(el);
  });

  test('every app-shell container hands its height to exactly one child', () => drive((doc) => {
    // The bug this exists for, twice over: a container declared a fixed set of
    // grid rows, and then the page turned out to have a different number of
    // children than tracks — `main` after its header was deleted, and `.pg`
    // whose banner is hidden in the normal case. Both times the pane that was
    // supposed to fill the viewport quietly landed in an `auto` track and
    // started sizing to its own content, with no error and every gate green.
    //
    // So the invariant is checked against the DOM as it actually renders, not
    // against the CSS alone: a fixed track count must match the children that
    // are really there, and anything else must be a flex column whose
    // height-taking child says so.
    const css = readFileSync(resolve(SITE, 'src', 'styles', 'global.css'), 'utf8');
    const declarationsOf = (selector: string): string => {
      const at = css.indexOf(selector);
      expect(at === -1 ? `${selector} (no such rule)` : selector).toBe(selector);
      const body = css.slice(at + selector.length);
      return body.slice(0, body.indexOf('}')).replace(/\/\*[\s\S]*?\*\//g, '');
    };
    /** `auto minmax(0, 1fr) auto` is three tracks, not five words. */
    const trackCount = (value: string): number =>
      value.replace(/[a-z-]+\([^)]*\)/gi, 'X').trim().split(/\s+/).filter(Boolean).length;
    /** A `<script>` and a `[hidden]` element generate no box, so neither is a
     *  grid item. This is exactly what both bugs turned on. */
    const rendered = (el: unknown): boolean => {
      const e = el as { tagName: string; hasAttribute(n: string): boolean };
      return e.tagName !== 'SCRIPT' && e.tagName !== 'STYLE' && !e.hasAttribute('hidden');
    };

    const chain: [string, string][] = [
      ['main', '.pg'],
      ['.pg', '.pg-body'],
    ];

    for (const [selector, fills] of chain) {
      const el = doc.querySelector(selector)!;
      expect(el).not.toBeNull();
      const kids = Array.from(el.children).filter(rendered);
      const block = declarationsOf(`[data-layout='app'] ${selector} {`);

      // A container that hands height down must be allowed to shrink first.
      expect(block).toContain('min-height: 0');

      const rows = block.match(/grid-template-rows:([^;]+);/);
      if (rows) {
        const hiddenTerminal = selector === '.pg' && doc.querySelector('.pg-term')?.hasAttribute('hidden');
        if (hiddenTerminal) {
          // Schematic intentionally leaves row 3 at zero, with the status
          // footer explicitly anchored after it rather than auto-placed in it.
          expect((el as unknown as HTMLElement).style.getPropertyValue('--pg-term-h')).toBe('0px');
          expect(declarationsOf("[data-layout='app'] .pg-statusline {")).toContain('grid-row: 4');
        }
        expect(trackCount(rows[1])).toBe(kids.length + (hiddenTerminal ? 1 : 0));
      } else {
        expect(block).toContain('display: flex');
        expect(block).toContain('flex-direction: column');
        // …and the child that takes the leftover has to claim it.
        expect(declarationsOf(`[data-layout='app'] ${fills} {`)).toContain('flex: 1');
        expect(doc.querySelector(fills)?.parentElement).toBe(el);
      }
    }

    // The editor's own chain is flex all the way down to CodeMirror, which
    // sizes to its content unless something gives it a height.
    expect(declarationsOf("[data-layout='app'] .pg-editor .pg-cm .cm-editor {")).toContain('height: 100%');
    expect(declarationsOf("[data-layout='app'] .pg-editor .pg-cm .cm-scroller {")).toContain('overflow: auto');
  }));

  test('ROM images follow their source file into imports and back', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      state: { version: LibcircVersion | null; artifact: unknown };
       compiler: LibcircClient;
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void; copySource(what: string): Promise<string> | null };
      flushPipeline(): Promise<void>; getSession(): Promise<SimSession | null>;
    } }).__playground;
    const wasm = await instantiateLibcirc(readFileSync(resolve(SITE, 'public/wasm/libcirc.wasm')));
    const decoder = new TextDecoder();
    const oldInit = island.compiler.init, oldCall = island.compiler.call, oldVersion = island.state.version;
    const previous = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const open = () => { if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb'); };
    island.compiler.init = async () => JSON.parse(decoder.decode(callVersion(wasm).bytes));
    island.compiler.call = async (op, request) => {
      const result = callOp(wasm, op, request);
      return op === 'compile' && result.status === 0
        ? { id: 1, op, status: 0, bytes: result.bytes }
        : { id: 1, op, status: result.status, text: decoder.decode(result.bytes) };
    };
    island.state.version = null;
    let added = '';
    try {
      open();
      const picker = doc.querySelector('.pg-switch-picker') as unknown as HTMLInputElement;
      const source = '// test.circ\ninput[4] pc\nrom code[8, 4](addr=pc.out)\noutput[8] out(in=code.out)\n\n// main.circ\nimport mem "test.circ"\ninput[4] pc\nmem a(pc=pc)\noutput[8] out(in=a)\n';
      const DiskFile = lastWindow!.File;
      Object.defineProperty(picker, 'files', { configurable: true, value: [new DiskFile([source], 'rom-project.circ')] });
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 100 && picker.disabled; i++) await new Promise((r) => setTimeout(r, 1));
      added = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
      await island.flushPipeline();
      click('.pg-file[data-file="0"]');
      // Truth builds a session without needing a canvas in this harness.
      click('.pg-view-tab[data-view="truth"]');
      await island.flushPipeline();
      const child = await island.getSession();
      click('.pg-term-mem');
      click('.pg-mem-load');
      const image = doc.querySelector('.pg-rom-box') as unknown as HTMLTextAreaElement;
      image.value = 'ab cd';
      image.dispatchEvent(new Event('input', { bubbles: true }));
      expect(child!.get('out')).toMatchObject({ ok: true, value: { value: 0xabn, defined: 255n } });
      click('.pg-file[data-file="1"]');
      await island.flushPipeline();
      const parent = await island.getSession();
      expect(parent!.get('out')).toMatchObject({ ok: true, value: { value: 0xabn, defined: 255n } });
      expect(doc.querySelectorAll('.pg-table tbody tr')).toHaveLength(16);
      expect(doc.querySelector('.pg-truth-chip')!.textContent).not.toContain('filtered');
      const csv = await island.hooks.copySource('csv');
      expect(csv).toContain('10101011');
      expect(csv).toContain('11001101');
      await parent!.reset(); parent!.set('pc', 1n);
      expect(parent!.get('out')).toMatchObject({ ok: true, value: { value: 0xcdn, defined: 255n } });
      click('.pg-file[data-file="0"]');
      await island.flushPipeline();
      expect((await island.getSession())!.peek('code', 1n)).toMatchObject({ ok: true, value: { value: 0xcdn } });
      click('.pg-mem-load');
      expect((doc.querySelector('.pg-rom-box') as unknown as HTMLTextAreaElement).value).toBe('ab cd');
      window.dispatchEvent(new Event('pagehide'));
      expect(JSON.parse(localStorage.getItem(STORE_KEY)!).sourceImages[JSON.stringify([added, 'test.circ'])]).toEqual({ code: 'ab cd' });
    } finally {
      click('.pg-view-tab[data-view="schematic"]');
      open(); click(`.pg-switch-project[data-pick="${previous}"]`);
      await island.flushPipeline();
      island.hooks.onArtifact(null, 'files-changed');
      island.state.artifact = null; island.state.version = oldVersion;
      island.compiler.init = oldInit; island.compiler.call = oldCall;
    }
  }));

  test('a ram takes a binary file from the memory panel while it runs', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      state: { version: LibcircVersion | null; artifact: unknown };
      compiler: LibcircClient;
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void };
      flushPipeline(): Promise<void>; getSession(): Promise<SimSession | null>;
    } }).__playground;
    const wasm = await instantiateLibcirc(readFileSync(resolve(SITE, 'public/wasm/libcirc.wasm')));
    const decoder = new TextDecoder();
    const oldInit = island.compiler.init, oldCall = island.compiler.call, oldVersion = island.state.version;
    const previous = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const open = () => { if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb'); };
    island.compiler.init = async () => JSON.parse(decoder.decode(callVersion(wasm).bytes));
    island.compiler.call = async (op, request) => {
      const result = callOp(wasm, op, request);
      return op === 'compile' && result.status === 0
        ? { id: 1, op, status: 0, bytes: result.bytes }
        : { id: 1, op, status: result.status, text: decoder.decode(result.bytes) };
    };
    island.state.version = null;
    const DiskFile = lastWindow!.File;
    const choose = async (name: string, bytes: number[]) => {
      const picker = doc.querySelector('.pg-mem-buttons .pg-mem-file') as unknown as HTMLInputElement;
      Object.defineProperty(picker, 'files', { configurable: true, value: [new DiskFile([new Uint8Array(bytes)], name)] });
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
    };
    try {
      open();
      const projects = doc.querySelector('.pg-switch-picker') as unknown as HTMLInputElement;
      const source = 'input[4] a\ninput[8] d\ninput we\ninput clk\nram data[8, 4](addr = a, din = d, we = we, clk = clk)\noutput[8] q(in = data.out)\n';
      Object.defineProperty(projects, 'files', { configurable: true, value: [new DiskFile([source], 'ram-project.circ')] });
      projects.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 100 && projects.disabled; i++) await new Promise((r) => setTimeout(r, 1));
      await island.flushPipeline();
      // Truth builds a session without needing a canvas in this harness.
      click('.pg-view-tab[data-view="truth"]');
      await island.flushPipeline();
      const session = (await island.getSession())!;
      click('.pg-term-mem');
      const load = doc.querySelector('.pg-mem-load') as unknown as HTMLButtonElement;
      expect(load.textContent).toBe('Load…');
      expect(Array.from(doc.querySelectorAll('.pg-mem-buttons [data-mem]'), (b) => b.getAttribute('data-mem'))).toEqual(['load', 'keep', 'save', 'clear', 'jump', 'refresh']);
      expect(load.disabled).toBe(false);
      expect(doc.querySelector('.pg-mem-hex')).toBeNull();
      // A ram starts with no kept image, and the panel says what that means.
      const keep = () => doc.querySelector('.pg-mem-keep') as unknown as HTMLButtonElement;
      const imageLineText = () => doc.querySelector('.pg-mem-image')?.textContent;
      expect(keep().textContent).toBe('Keep image');
      expect(imageLineText()).toBe('no kept image · a reset empties this ram');

      await choose('prog.bin', [0xab, 0xcd]);
      expect(session.peek('data', 0n)).toMatchObject({ ok: true, value: { value: 0xabn, defined: 255n } });
      expect(session.peek('data', 1n)).toMatchObject({ ok: true, value: { value: 0xcdn, defined: 255n } });
      expect(session.peek('data', 2n)).toMatchObject({ ok: true, value: { defined: 0n } });
      expect(doc.querySelector('.pg-status')?.textContent).toBe('Loaded prog.bin into data (2 words).');
      expect(Array.from(doc.querySelectorAll('.pg-mem-cell')).slice(0, 2).map((c) => c.textContent)).toEqual(['10101011', '11001101']);

      // A file the memory cannot hold is refused beside the grid, and the
      // contents stay.
      await choose('big.bin', new Array(17).fill(1));
      expect(doc.querySelector('.pg-mem-error')?.textContent).toBe('big.bin: 17 words exceed capacity 16');
      expect(session.peek('data', 0n)).toMatchObject({ ok: true, value: { value: 0xabn } });

      // A reset empties a ram with no kept image: the file was contents, not
      // a preload.
      await session.reset();
      expect((await island.getSession())!.peek('data', 0n)).toMatchObject({ ok: true, value: { defined: 0n } });

      // Nothing to keep while every word is unknown.
      keep().click();
      expect(doc.querySelector('.pg-status')?.textContent).toBe('data holds nothing to keep; every word is unknown.');
      expect(keep().textContent).toBe('Keep image');

      // Keep image snapshots what the ram holds, up to the last known word;
      // the unknown word before it becomes zero, and the status says so.
      await choose('prog.bin', [0xab, 0xcd]);
      expect((await island.getSession())!.poke('data', 3n, 0x77n, 0xffn).ok).toBe(true);
      keep().click();
      expect(doc.querySelector('.pg-status')?.textContent).toBe('Kept 4 words of data; a reset restores them. 1 unknown word before the last became zero.');
      expect(keep().textContent).toBe('Forget image');
      expect(keep().getAttribute('data-kept')).toBe('true');
      expect(imageLineText()).toBe('kept image · 4 words · a reset restores it');

      // What the circuit does after that is not the image: a reset puts the
      // kept words back and drops the rest.
      expect((await island.getSession())!.poke('data', 0n, 0x01n, 0xffn).ok).toBe(true);
      expect((await island.getSession())!.poke('data', 9n, 0x09n, 0xffn).ok).toBe(true);
      await (await island.getSession())!.reset();
      const after = (await island.getSession())!;
      expect([0n, 1n, 2n, 3n].map((addr) => { const r = after.peek('data', addr); return r.ok ? [r.value.value, r.value.defined] : null; }))
        .toEqual([[0xabn, 255n], [0xcdn, 255n], [0n, 255n], [0x77n, 255n]]);
      expect(after.peek('data', 9n)).toMatchObject({ ok: true, value: { defined: 0n } });

      // The Share link carries the kept image beside the source.
      const written: string[] = [];
      const nav = globalThis.navigator as unknown as { clipboard?: unknown };
      const savedClipboard = Object.getOwnPropertyDescriptor(nav, 'clipboard');
      Object.defineProperty(nav, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { written.push(t); } } });
      try {
        click('.pg-share');
        await new Promise((r) => setTimeout(r, 100));
        expect(written).toHaveLength(1);
        const images = await decodeShareImages(new URL(written[0]).hash, webStreamsCodec());
        expect(images).toEqual({ ok: true, images: { 'main.circ': { data: 'abcd0077' } } });
      } finally {
        if (savedClipboard) Object.defineProperty(nav, 'clipboard', savedClipboard); else delete nav.clipboard;
      }

      // Forget image makes it the other kind of ram again.
      keep().click();
      expect(doc.querySelector('.pg-status')?.textContent).toBe('data keeps no image now; a reset empties it.');
      expect(keep().textContent).toBe('Keep image');
      expect(imageLineText()).toBe('no kept image · a reset empties this ram');
      await (await island.getSession())!.reset();
      expect((await island.getSession())!.peek('data', 0n)).toMatchObject({ ok: true, value: { defined: 0n } });
    } finally {
      click('.pg-view-tab[data-view="schematic"]');
      open(); click(`.pg-switch-project[data-pick="${previous}"]`);
      await island.flushPipeline();
      island.hooks.onArtifact(null, 'files-changed');
      island.state.artifact = null; island.state.version = oldVersion;
      island.compiler.init = oldInit; island.compiler.call = oldCall;
    }
  }));

  test('file selection rebuilds the active circuit and rejects late parent replies', async () => driveAsync(async (doc) => {
    const island = (doc.querySelector('.pg') as unknown as { __playground: {
      state: { tabs: FileTabsState; version: LibcircVersion | null; artifact: { hash: number; bytes: Uint8Array } | null; analysis: { symbols: { name: string }[] } | null };
      compiler: LibcircClient;
      operations: OperationStore;
      operationSlots: Partial<Record<'analyze' | 'compile', string>>;
      hooks: { onArtifact(bytes: Uint8Array | null, reason: string): void; copySource(what: string): Promise<string> | null };
      flushPipeline(): Promise<void>; getSession(): Promise<SimSession | null>;
    } }).__playground;
    const wasm = await instantiateLibcirc(readFileSync(resolve(SITE, 'public/wasm/libcirc.wasm')));
    const decoder = new TextDecoder();
    const originalInit = island.compiler.init;
    const originalCall = island.compiler.call;
    const originalVersion = island.state.version;
    const originalId = doc.querySelector('.pg-switch-project[aria-current="true"]')!.getAttribute('data-pick')!;
    const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
    const choose = (id: string) => {
      if (doc.querySelector('.pg-switch')!.hasAttribute('hidden')) click('.pg-crumb');
      click(`.pg-switch-project[data-pick="${id}"]`);
    };
    const requests: { op: string; root: string; files: string[] }[] = [];
    const held: { op: string; release(): void }[] = [];
    let holdParent = false;
    let pendingParent: Promise<void> | null = null;
    island.compiler.init = async () => JSON.parse(decoder.decode(callVersion(wasm).bytes));
    island.compiler.call = async (op, request) => {
      requests.push({ op, root: request.root, files: Object.keys(request.files) });
      const out = callOp(wasm, op, request);
      const reply: WorkerReply = op === 'compile' && out.status === 0
        ? { id: requests.length, op, status: 0, bytes: out.bytes }
        : { id: requests.length, op, status: out.status, text: decoder.decode(out.bytes) };
      if (holdParent && request.root === '/playground/root.circ') {
        return new Promise((resolve) => held.push({ op, release: () => resolve(reply) }));
      }
      return reply;
    };
    island.state.version = null;
    try {
      choose('tour:6');
      await island.flushPipeline();
      expect(island.state.tabs.files.map((f) => f.name)).toEqual(['half_adder.circ', 'root.circ']);
      expect(island.state.tabs.active).toBe(1);
      const parent = await island.getSession();
      expect(parent!.pins.filter((p) => p.kind === 'in').map((p) => p.name)).toEqual(['a', 'b', 'cin']);
      parent!.set('a', 1n);
      expect(doc.querySelector('.pg-preview')?.textContent).toContain('ha1');

      holdParent = true;
      pendingParent = island.flushPipeline();
      await new Promise((r) => setTimeout(r, 0));
      expect(held.map((h) => h.op).sort()).toEqual(['analyze', 'compile']);
      const parentAnalyze = island.operationSlots.analyze!;
      const parentCompile = island.operationSlots.compile!;
      click('.pg-file[data-file="0"]');
      expect(parent!.isAlive).toBe(false);
      expect(island.state.artifact).toBeNull();
      expect((doc.querySelector('.pg-download') as unknown as HTMLButtonElement).disabled).toBe(true);
      expect(doc.querySelector('.pg-preview')?.textContent).toBe('');
      await island.flushPipeline();
      expect(island.operations.lookup(parentAnalyze)).toMatchObject({ kind: 'found', operation: { state: 'superseded' } });
      expect(island.operations.lookup(parentCompile)).toMatchObject({ kind: 'found', operation: { state: 'superseded' } });
      const childHash = island.state.artifact!.hash;
      const child = await island.getSession();
      expect(child!.pins.filter((p) => p.kind === 'in').map((p) => p.name)).toEqual(['a', 'b']);
      expect(child!.get('a')).toMatchObject({ ok: true, value: { value: 0n } });
      expect(doc.querySelector('.pg-console-title')?.textContent).toBe('circ-compile half_adder.circ --sim');
      expect(doc.querySelector('.pg-download .pg-action-label')?.textContent).toBe('half-adder.wasm');
      expect(doc.querySelector('.pg-preview')?.textContent).not.toContain('ha1');
      expect(toSource(island.state.tabs)).toBe(tour[5].source);
      window.dispatchEvent(new Event('pagehide'));
      expect(JSON.parse(localStorage.getItem(STORE_KEY)!).activeFile).toBe('half_adder.circ');

      holdParent = false;
      for (const reply of held.splice(0)) reply.release();
      await pendingParent;
      expect(island.state.artifact!.hash).toBe(childHash);
      expect(island.state.analysis!.symbols.some((s) => s.name === 'cin')).toBe(false);
      expect(doc.querySelector('.pg-preview')?.textContent).not.toContain('ha1');
      expect(child!.isAlive).toBe(true);
      click('.pg-view-tab[data-view="truth"]');
      await island.flushPipeline();
      expect(doc.querySelector('.pg-truth-chip')?.textContent).toContain('2 input bits');
      expect(Array.from(doc.querySelectorAll('.pg-table th[data-symbol-name]'), (th) => th.getAttribute('data-symbol-name'))).toEqual(['a', 'b', 'sum', 'carry']);
      expect(doc.querySelectorAll('.pg-table tbody tr')).toHaveLength(4);
      const header = doc.querySelector('.pg-table th[data-symbol-name="a"]') as unknown as HTMLElement;
      header.dispatchEvent(new Event('pointerenter'));
      expect(doc.querySelector('.cm-circ-linked')?.textContent).toBe('a');
      header.dispatchEvent(new Event('pointerleave'));
      expect((await island.hooks.copySource('csv'))?.split('\n')[0]).toBe('a,b,sum,carry');
      child!.set('a', 1n); child!.set('b', 1n);
      expect(child!.get('carry')).toMatchObject({ ok: true, value: { value: 1n } });
      const childRequests = requests.filter((r) => r.root === '/playground/half_adder.circ');
      expect(new Set(childRequests.map((r) => r.op))).toEqual(new Set(['analyze', 'compile', 'preview', 'truth_table']));
      for (const request of childRequests) expect(request.files).toEqual(['/playground/half_adder.circ', '/playground/root.circ']);

      click('.pg-file[data-file="1"]');
      expect(child!.isAlive).toBe(false);
      await island.flushPipeline();
      expect((await island.getSession())!.pins.filter((p) => p.kind === 'in').map((p) => p.name)).toEqual(['a', 'b', 'cin']);
      expect(doc.querySelector('.pg-console-title')?.textContent).toBe('circ-compile root.circ --sim');
    } finally {
      holdParent = false;
      for (const reply of held.splice(0)) reply.release();
      await pendingParent;
      click('.pg-view-tab[data-view="schematic"]');
      choose(originalId);
      await island.flushPipeline();
      island.hooks.onArtifact(null, 'files-changed');
      island.state.artifact = null;
      island.state.version = originalVersion;
      island.compiler.init = originalInit;
      island.compiler.call = originalCall;
    }
  }));

});
