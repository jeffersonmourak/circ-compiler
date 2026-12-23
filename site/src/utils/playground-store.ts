// One key, one schema-versioned envelope, one origin-local store.
//
// Everything here is pure over an injected storage and timer, so `bun test`
// drives the quota path, the eviction path and the debounce without touching a
// global or waiting on a real clock. The island passes `browserStorage()`.
//
// Phase 3 populates `layout.ratios` only. The other fields ship with their
// defaults so later phases fill them without a second key and without a
// version bump.

import { tooLargeMessage, type DecodeResult, type HashIntent, type ShareKey } from './share-link.ts';
import { normalizeEditorPreferences, type EditorPreferences } from './editor-preferences.ts';
import { normalizeSourceImages, type SourceImages } from './source-images.ts';
import { normalizeModuleFaces, type FaceEntry, type ModuleFaces } from './module-faces.ts';
/** The content owns the tier vocabulary; this module only maps it to a
 *  heading. A type import is erased, so the store still pulls no content
 *  into the playground bundle. */
import type { ExampleLevel } from '../content/examples.ts';

export const STORE_KEY = 'circ.playground.v1';
export const STORE_VERSION = 3;
export const MAX_SCRATCH = 16;
export const MAX_SOURCE_BYTES = 32 * 1024;
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const WRITE_DEBOUNCE_MS = 500;

/**
 * The caps in force. They exist because the envelope lives in localStorage,
 * where one origin's quota is small. The dev playground keeps its projects on
 * disk instead (`scripts/disk-storage.ts`) and lifts them, so that no project
 * is ever evicted or skipped there: a project missing from a write would read
 * as a deletion.
 */
const limits = { scratch: MAX_SCRATCH, sourceBytes: MAX_SOURCE_BYTES, envelopeBytes: MAX_ENVELOPE_BYTES };

export function liftStoreLimits(): void {
  limits.scratch = Number.MAX_SAFE_INTEGER;
  limits.sourceBytes = Number.MAX_SAFE_INTEGER;
  limits.envelopeBytes = Number.MAX_SAFE_INTEGER;
}

/** Test seam: back to the localStorage caps. */
export function restoreStoreLimits(): void {
  limits.scratch = MAX_SCRATCH;
  limits.sourceBytes = MAX_SOURCE_BYTES;
  limits.envelopeBytes = MAX_ENVELOPE_BYTES;
}

/**
 * The canvas region's three views. Data is not among them: it is a panel that
 * section of the Bench beside every view, and diagnostics are the bottom
 * panel's Problems tab.
 */
export type View = 'schematic' | 'live' | 'truth';
export const VIEWS: readonly View[] = ['schematic', 'live', 'truth'];

/** The bottom panel's two tabs. Whether the panel is open is not stored: it
 *  starts folded on every visit, as the drawer always has. */
export const PANEL_TABS = ['console', 'problems'] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The rail's panels: one at a time beside the stage, or none. The source
 *  is one of them. */
export const SIDE_PANELS = ['code', 'library', 'agent', 'settings'] as const;
export type SidePanel = (typeof SIDE_PANELS)[number];

/** Which rows of the workspace explorer the reader has open. Ids, not
 *  indices: a group or project keeps its expansion across a content change
 *  that renumbers everything around it. */
export interface WorkspaceState {
  expanded: string[];
}

/** `example:<slug>` | `tour:<n>` | `scratch:<id>`. */
export type PickId = string;

export interface ScratchProject {
  id: PickId;
  name: string;
  /** The combined marker text. Never an example or tour body — those are
   *  stored by id, because a copy goes stale the moment the content changes. */
  source: string;
  /** Epoch ms. The key eviction sorts on. */
  updatedAt: number;
}

export interface LayoutState {
  /** The source column, in CSS pixels (design file: `480px 1px minmax(0, 1fr)`).
   *  The reader's intent: clamped on render, never on commit. */
  sourceWidth: number;
  /** Splitter id → first-pane fraction, strictly between 0 and 1. `drawer` is
   *  the output panels' share above the drawer, until Phase 6 moves it to a
   *  height; `main` left with version 1. */
  ratios: Record<string, number>;
  /** The Bench column, in CSS pixels. Intent, like the source column's:
   *  clamped on render, never on commit. */
  benchWidth: number;
  /** True while the source is not the open side panel (wide layout only).
   *  Kept beside `side` so an envelope from before the source was a panel
   *  still says whether its source was showing. */
  sourceHidden: boolean;
  /** The Library, Agent and Settings panels' shared width, in CSS pixels.
   *  The source keeps its own, `sourceWidth`. */
  sideWidth: number;
}
export const DEFAULT_SIDE_WIDTH = 320;
export const MIN_SIDE_WIDTH = 240;
const MAX_SIDE_WIDTH = 4096;
function normalizeSideWidth(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SIDE_WIDTH;
  const px = Math.round(raw);
  return px < MIN_SIDE_WIDTH || px > MAX_SIDE_WIDTH ? DEFAULT_SIDE_WIDTH : px;
}
/** The open panel of a stored envelope. One written before the source was a
 *  panel has `side` and `sourceHidden` apart: another panel wins, and with
 *  none open the source is the panel unless it was hidden. */
function normalizeSide(side: unknown, sourceHidden: boolean): SidePanel | null {
  if (SIDE_PANELS.includes(side as SidePanel)) return side as SidePanel;
  return sourceHidden ? null : 'code';
}
export const DEFAULT_SOURCE_WIDTH = 480;
export const DEFAULT_BENCH_WIDTH = 288;
export const MIN_BENCH_WIDTH = 240;
const MAX_BENCH_WIDTH = 720;
/** The Bench's sections, in the order its tabs list them. */
export const BENCH_SECTIONS = ['pins', 'clock', 'memory', 'faces', 'engine'] as const;
export type BenchSection = (typeof BENCH_SECTIONS)[number];
/** What the Bench remembers besides its width: the sections folded shut.
 *  Pins is `dataOpen` and the Clock opens per visit, so neither is listed. */
export interface BenchState {
  collapsed: BenchSection[];
  /** True while the reader has put the whole Bench away. */
  hidden: boolean;
}
const MIN_SOURCE_WIDTH = 320;
const MAX_SOURCE_WIDTH = 8192;

/**
 * Stored in camelCase deliberately: an envelope key must never be spreadable
 * into a libcirc `options` object, where an unknown key is a bad request and
 * never a silent default. The translation is field by field, elsewhere.
 */
export interface PlaygroundSettings {
  expandMacros: boolean;
  expandDisplay: boolean;
  format: 'markdown' | 'csv' | 'json';
  valueFormat: 'binary' | 'hex' | 'decimal';
  /** 1..24; the page default is 12 while the library's own is 16, which is why
   *  the page always sends the option explicitly. */
  truthTableCap: number;
  warningsAsErrors: boolean;
  /** The engine behind the live session. `event` models every gate delay;
   *  `compiled` gives settled values only, faster. */
  engine: 'event' | 'compiled';
  /** Declared `rom` name → hex image. */
  romImages: Record<string, string>;
}

export interface PlaygroundEnvelope {
  sourceImages: SourceImages;
  /** The chip face each module file wears, keyed as `sourceImages` is. */
  moduleFaces: ModuleFaces;
  version: number;
  scratch: ScratchProject[];
  activeId: PickId | null;
  /** A file name inside the active project, not a path. */
  activeFile: string | null;
  layout: LayoutState;
  settings: PlaygroundSettings;
  editor: EditorPreferences;
  view: View;
  /** The Bench's Pins section, unfolded or not; its rows are the session's. */
  dataOpen: boolean;
  bench: BenchState;
  /** Open drawer height in CSS pixels; clamped on render, not on read. */
  drawerHeight: number;
  /** The bottom panel's tab. */
  panel: PanelTab;
  /** The rail's open panel, if any. */
  side: SidePanel | null;
  ws: WorkspaceState;
}

export type StoreNote =
  | { kind: 'images-skipped' }
  | { kind: 'reset'; reason: 'version' | 'corrupt' }
  | { kind: 'evicted'; names: string[] }
  /** Sources over `MAX_SOURCE_BYTES`: kept in memory so the reader keeps
   *  typing, omitted from what is written. */
  | { kind: 'skipped'; names: string[] }
  | { kind: 'disabled'; reason: 'quota' | 'unavailable' };

/** Injected so a test never touches a global. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TimerLike {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** All three display groups start open; project files are revealed at load. */
export const DEFAULT_WS: WorkspaceState = { expanded: ['tour', 'examples', 'yours'] };
/** Enough for every group plus every project; past this the envelope is being
 *  used as a scratchpad by something other than a reader. */
const MAX_EXPANDED = 128;
const FORMATS: readonly PlaygroundSettings['format'][] = ['markdown', 'csv', 'json'];
const VALUE_FORMATS: readonly PlaygroundSettings['valueFormat'][] = ['binary', 'hex', 'decimal'];

export function defaultSettings(): PlaygroundSettings {
  return {
    expandMacros: false,
    expandDisplay: false,
    // The page parses the truth table as JSON; the library's own default is
    // markdown, which is why this is always sent explicitly.
    format: 'json',
    valueFormat: 'binary',
    truthTableCap: 12,
    warningsAsErrors: false,
    engine: 'event',
    romImages: {},
  };
}

export function normalizeTruthTableCap(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.min(24, Math.round(value))) : 12;
}

export function defaultEnvelope(): PlaygroundEnvelope {
  return {
    sourceImages: {},
    moduleFaces: {},
    version: STORE_VERSION,
    scratch: [],
    activeId: null,
    activeFile: null,
    layout: { sourceWidth: DEFAULT_SOURCE_WIDTH, ratios: {}, benchWidth: DEFAULT_BENCH_WIDTH, sourceHidden: false, sideWidth: DEFAULT_SIDE_WIDTH },
    settings: defaultSettings(),
    editor: normalizeEditorPreferences(undefined),
    view: 'live',
    dataOpen: true,
    bench: { collapsed: [], hidden: false },
    drawerHeight: 320,
    panel: 'console',
    side: 'code',
    ws: { expanded: [...DEFAULT_WS.expanded] },
  };
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A whole number of pixels the bench can show; anything else is the default. */
function normalizeSourceWidth(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SOURCE_WIDTH;
  const px = Math.round(raw);
  return px < MIN_SOURCE_WIDTH || px > MAX_SOURCE_WIDTH ? DEFAULT_SOURCE_WIDTH : px;
}

/**
 * A version-1 envelope reshaped for version 2, field by field, so a key the
 * old writer never produced is simply absent and `normalize` defaults it. The
 * scratch projects ride through untouched: a schema move is not a reset.
 * The old output tab becomes a view (`preview → schematic`, `simulate` and
 * `data → live`, `truth → truth`); the dock's state becomes the footer's; the
 * main splitter's share is dropped for the source column's width.
 */
export function migrateV1(raw: Record<string, unknown>): Record<string, unknown> {
  const tab = raw.tab;
  const view: View = tab === 'truth' ? 'truth' : tab === 'simulate' || tab === 'data' ? 'live' : 'schematic';
  const dock = isObject(raw.dock) ? raw.dock : {};
  const layout = isObject(raw.layout) ? raw.layout : {};
  const ratios = isObject(layout.ratios) ? { ...layout.ratios } : {};
  delete ratios.main;
  const out: Record<string, unknown> = {
    ...raw,
    version: 2,
    view,
    // The Data tab was a face of the live session; a reader who left the page
    // on it finds their rows in the panel, open over the live view.
    dataOpen: tab === 'data',
    footer: { open: dock.open, tab: dock.tab },
    layout: { sourceWidth: DEFAULT_SOURCE_WIDTH, ratios },
  };
  delete out.tab;
  delete out.dock;
  return out;
}

/** Ids only, deduped and capped. An id names nothing in the envelope, so one
 *  that no longer matches a group or project is simply never read. */
function normalizeWorkspace(raw: unknown): WorkspaceState {
  if (!isObject(raw) || !Array.isArray(raw.expanded)) {
    return { expanded: [...DEFAULT_WS.expanded] };
  }
  const seen = new Set<string>();
  for (const id of raw.expanded) {
    if (typeof id !== 'string' || id === '') continue;
    // Version 1 and the early version-2 bench both wrote tier ids. Upgrade
    // either here so existing version-2 readers keep their open groups too.
    seen.add(['introduction', 'building-blocks', 'advanced'].includes(id) ? 'examples' : id);
    if (seen.size >= MAX_EXPANDED) break;
  }
  return { expanded: [...seen] };
}

/** A whole number of pixels the Bench can be; anything else is the default. */
function normalizeBenchWidth(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BENCH_WIDTH;
  const px = Math.round(raw);
  return px < MIN_BENCH_WIDTH || px > MAX_BENCH_WIDTH ? DEFAULT_BENCH_WIDTH : px;
}

function normalizeBench(raw: unknown): BenchState {
  const out: BenchState = { collapsed: [], hidden: isObject(raw) && raw.hidden === true };
  if (!isObject(raw) || !Array.isArray(raw.collapsed)) return out;
  for (const id of BENCH_SECTIONS) {
    if (id !== 'pins' && id !== 'clock' && raw.collapsed.includes(id)) out.collapsed.push(id);
  }
  return out;
}

/**
 * A version-2 envelope reshaped for version 3. The floating Data card became
 * the Bench's Pins section: its per-project positions have nothing left to
 * place, and a reader who had the card closed still finds the section open,
 * because the Bench is a column and not an overlay. The footer's state is
 * mapped below. Everything else rides through, and the fields version 3 adds
 * are absent, so `normalize` defaults them.
 */
export function migrateV2(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw, version: 3, dataOpen: true };
  delete out.dataPanel;
  // The footer under the editor is gone: its diagnostics list is the bottom
  // panel's Problems tab and its settings form is the rail's Settings panel.
  // A reader who left it open on one finds that one where it went.
  const footer = isObject(raw.footer) ? raw.footer : {};
  delete out.footer;
  if (footer.open === true && footer.tab === 'settings') out.side = 'settings';
  if (footer.open === true && footer.tab !== 'settings') out.panel = 'problems';
  return out;
}

function normalizeSettings(raw: unknown): PlaygroundSettings {
  const out = defaultSettings();
  if (!isObject(raw)) return out;
  if (typeof raw.expandMacros === 'boolean') out.expandMacros = raw.expandMacros;
  if (typeof raw.expandDisplay === 'boolean') out.expandDisplay = raw.expandDisplay;
  if (typeof raw.warningsAsErrors === 'boolean') out.warningsAsErrors = raw.warningsAsErrors;
  if (raw.engine === 'event' || raw.engine === 'compiled') out.engine = raw.engine;
  if (FORMATS.includes(raw.format as PlaygroundSettings['format'])) {
    out.format = raw.format as PlaygroundSettings['format'];
  }
  if (VALUE_FORMATS.includes(raw.valueFormat as PlaygroundSettings['valueFormat'])) {
    out.valueFormat = raw.valueFormat as PlaygroundSettings['valueFormat'];
  }
  if (typeof raw.truthTableCap === 'number' && Number.isFinite(raw.truthTableCap)) {
    out.truthTableCap = normalizeTruthTableCap(raw.truthTableCap);
  }
  if (isObject(raw.romImages)) {
    for (const [name, hex] of Object.entries(raw.romImages)) {
      if (typeof hex === 'string') out.romImages[name] = hex;
    }
  }
  return out;
}

function normalizeScratch(raw: unknown): ScratchProject[] {
  if (!Array.isArray(raw)) return [];
  const kept: ScratchProject[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const { id, name, source, updatedAt } = entry;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof source !== 'string') continue;
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) continue;
    // Drop the project rather than silently truncating someone's source.
    if (utf8Bytes(source) > limits.sourceBytes) continue;
    kept.push({ id, name, source, updatedAt });
  }
  kept.sort((a, b) => b.updatedAt - a.updatedAt);
  return kept.slice(0, limits.scratch);
}

function normalizeRatios(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'drawer') continue; // The old share has no pixel meaning.
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Never throws. Every unrecognised key is dropped, which is what stops a
 * hand-edited envelope from smuggling anything downstream. Only a parse
 * failure or a wrong version yields a note; everything else degrades quietly
 * to a default.
 */
export function normalize(raw: unknown): { envelope: PlaygroundEnvelope; note: StoreNote | null } {
  if (!isObject(raw)) return { envelope: defaultEnvelope(), note: { kind: 'reset', reason: 'corrupt' } };
  const v2 = raw.version === 1 ? migrateV1(raw) : raw;
  const body = v2.version === 2 ? migrateV2(v2) : v2;
  if (body.version !== STORE_VERSION) {
    // No migration path from a version this code does not know: a mismatch
    // resets rather than guesses.
    return { envelope: defaultEnvelope(), note: { kind: 'reset', reason: 'version' } };
  }

  const scratch = normalizeScratch(body.scratch);
  const ids = new Set(scratch.map((p) => p.id));
  const activeId =
    typeof body.activeId === 'string' && (!body.activeId.startsWith('scratch:') || ids.has(body.activeId))
      ? body.activeId
      : null;

  return {
    envelope: {
      sourceImages: normalizeSourceImages(body.sourceImages),
      moduleFaces: normalizeModuleFaces(body.moduleFaces),
      version: STORE_VERSION,
      scratch,
      activeId,
      activeFile: typeof body.activeFile === 'string' ? body.activeFile : null,
      layout: {
        sourceWidth: normalizeSourceWidth(isObject(body.layout) ? body.layout.sourceWidth : null),
        ratios: normalizeRatios(isObject(body.layout) ? body.layout.ratios : null),
        benchWidth: normalizeBenchWidth(isObject(body.layout) ? body.layout.benchWidth : null),
        sourceHidden: normalizeSide(body.side, isObject(body.layout) && body.layout.sourceHidden === true) !== 'code',
        sideWidth: normalizeSideWidth(isObject(body.layout) ? body.layout.sideWidth : null),
      },
      settings: normalizeSettings(body.settings),
      editor: normalizeEditorPreferences(body.editor),
      // A view this code does not have falls back like any other unrecognised
      // value rather than resetting anything.
      view: VIEWS.includes(body.view as View) ? (body.view as View) : 'live',
      dataOpen: body.dataOpen !== false,
      bench: normalizeBench(body.bench),
      drawerHeight: typeof body.drawerHeight === 'number' && Number.isFinite(body.drawerHeight) && body.drawerHeight > 0 ? body.drawerHeight : 320,
      panel: PANEL_TABS.includes(body.panel as PanelTab) ? (body.panel as PanelTab) : 'console',
      side: normalizeSide(body.side, isObject(body.layout) && body.layout.sourceHidden === true),
      ws: normalizeWorkspace(body.ws),
    },
    note: null,
  };
}

export function readEnvelope(storage: StorageLike | null): {
  envelope: PlaygroundEnvelope;
  note: StoreNote | null;
} {
  if (!storage) return { envelope: defaultEnvelope(), note: { kind: 'disabled', reason: 'unavailable' } };
  let text: string | null;
  try {
    text = storage.getItem(STORE_KEY);
  } catch {
    // Access itself throws in a private window or with site data blocked.
    return { envelope: defaultEnvelope(), note: { kind: 'disabled', reason: 'unavailable' } };
  }
  if (text === null) return { envelope: defaultEnvelope(), note: null };
  try {
    return normalize(JSON.parse(text));
  } catch {
    return { envelope: defaultEnvelope(), note: { kind: 'reset', reason: 'corrupt' } };
  }
}

/**
 * Removes the least-recently-updated project and returns its name, or null
 * when there is nothing left to remove.
 *
 * `keep` is never evicted — it is the project the reader is typing into, and
 * losing that one to make room for older ones is the worst possible trade.
 * When only `keep` remains this returns null and the caller stops.
 */
export function evictOldest(env: PlaygroundEnvelope, keep?: PickId | null): string | null {
  let oldest = -1;
  for (let i = 0; i < env.scratch.length; i += 1) {
    if (keep && env.scratch[i].id === keep) continue;
    if (oldest === -1 || env.scratch[i].updatedAt < env.scratch[oldest].updatedAt) oldest = i;
  }
  if (oldest === -1) return null;
  const [removed] = env.scratch.splice(oldest, 1);
  return removed.name;
}

function isQuotaError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22
  );
}

/**
 * Serialise, trim to the envelope cap by evicting least-recently-updated
 * projects, then write. A quota error evicts once more and retries exactly
 * once; a second failure — or a non-quota error — disables persistence for the
 * session, which the caller surfaces.
 */
export function writeEnvelope(
  env: PlaygroundEnvelope,
  storage: StorageLike | null,
  keep?: PickId | null,
): { ok: boolean; note: StoreNote | null; skipped: ScratchProject[] } {
  if (!storage) {
    return { ok: false, note: { kind: 'disabled', reason: 'unavailable' }, skipped: [] };
  }
  // A source over the per-source cap is omitted WHOLE from what is written —
  // never as a record with a missing source, which `normalize` would drop on
  // the next read with no note at all. It stays in memory, so the reader keeps
  // typing and only loses persistence for that one project.
  const skipped = env.scratch.filter((p) => utf8Bytes(p.source) > limits.sourceBytes);
  const skippedIds = new Set(skipped.map((p) => p.id));
  // Images must never evict source projects. Fit them only after the source
  // envelope is within its existing budget; oversized images stay in memory.
  let imagesSkipped = false;
  const serialize = (includeImages = true) => {
    const base = { ...env, sourceImages: {}, scratch: env.scratch.filter((p) => !skippedIds.has(p.id)) };
    const text = JSON.stringify({ ...base, sourceImages: includeImages ? env.sourceImages : {} });
    imagesSkipped = includeImages && utf8Bytes(text) > limits.envelopeBytes && Object.keys(env.sourceImages).length > 0;
    return imagesSkipped ? JSON.stringify(base) : text;
  };

  const evicted: string[] = [];
  let text = serialize(false);
  while (utf8Bytes(text) > limits.envelopeBytes) {
    const name = evictOldest(env, keep);
    if (name === null) break;
    evicted.push(name);
    text = serialize(false);
  }
  text = serialize();

  const evictedNote = (): StoreNote | null =>
    evicted.length > 0 ? { kind: 'evicted', names: [...evicted] } : null;

  try {
    storage.setItem(STORE_KEY, text);
    return { ok: true, note: evictedNote() ?? (imagesSkipped ? { kind: 'images-skipped' } : null), skipped };
  } catch (err) {
    if (!isQuotaError(err)) {
      return { ok: false, note: { kind: 'disabled', reason: 'unavailable' }, skipped };
    }
    const name = evictOldest(env, keep);
    if (name === null) return { ok: false, note: { kind: 'disabled', reason: 'quota' }, skipped };
    evicted.push(name);
    try {
      storage.setItem(STORE_KEY, serialize());
      return { ok: true, note: evictedNote(), skipped };
    } catch {
      return { ok: false, note: { kind: 'disabled', reason: 'quota' }, skipped };
    }
  }
}

/** `globalThis.localStorage` behind a try/catch: access throws in a private
 *  window or with site data blocked, not merely on write. */
export function browserStorage(): StorageLike | null {
  try {
    const ls = (globalThis as { localStorage?: StorageLike }).localStorage;
    if (!ls) return null;
    // Probe: some browsers only throw on first use.
    const probe = `${STORE_KEY}.probe`;
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    return ls;
  } catch {
    return null;
  }
}

export function describeNote(note: StoreNote, context: 'save' | 'import' = 'save'): string {
  switch (note.kind) {
    case 'images-skipped':
      return 'Memory images are too large to save. They stay available until you reload.';
    case 'reset':
      return note.reason === 'version'
        ? 'Saved playground settings were from an older version and have been reset.'
        : 'Saved playground settings could not be read and have been reset.';
    case 'skipped':
      if (context === 'import') return `Could not import ${note.names.join(', ')}: each circuit must fit in ${limits.sourceBytes / 1024} KiB.`;
      return `${note.names.length === 1 ? 'One project is' : `${note.names.length} projects are`} too large to save (${note.names.join(', ')}); they stay open but will not survive a reload.`;
    case 'evicted':
      return `Storage was full, so ${note.names.length === 1 ? 'the oldest saved project' : 'the oldest saved projects'} (${note.names.join(', ')}) ${note.names.length === 1 ? 'was' : 'were'} removed.`;
    case 'disabled':
      return note.reason === 'quota'
        ? 'Storage is full, so this session will not be saved.'
        : 'This browser is not saving playground state, so your work will not persist.';
  }
}

export interface PlaygroundStore {
  readonly envelope: PlaygroundEnvelope;
  /** False once persistence has been disabled for the session. */
  readonly enabled: boolean;
  update(mutate: (draft: PlaygroundEnvelope) => void): void;
  /** Writes now, cancelling any pending debounce. */
  flush(): { ok: boolean; note: StoreNote | null; skipped: ScratchProject[] } | null;
  /** Notes buffered before the first subscriber are delivered on subscribe. */
  onNote(fn: (note: StoreNote) => void): () => void;
}

const defaultTimers: TimerLike = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

export function createStore(opts: {
  storage?: StorageLike | null;
  timers?: TimerLike;
} = {}): PlaygroundStore {
  const storage = opts.storage === undefined ? browserStorage() : opts.storage;
  const timers = opts.timers ?? defaultTimers;

  const initial = readEnvelope(storage);
  let envelope = initial.envelope;
  let enabled = storage !== null;
  let timer: number | null = null;

  const buffered: StoreNote[] = [];
  const listeners = new Set<(note: StoreNote) => void>();
  const emit = (note: StoreNote | null) => {
    if (!note) return;
    if (listeners.size === 0) {
      buffered.push(note);
      return;
    }
    for (const fn of listeners) fn(note);
  };
  emit(initial.note);
  if (initial.note?.kind === 'disabled') enabled = false;

  /** Never evict the project the reader is in. */
  const writeNow = () => {
    if (!enabled) return;
    const result = writeEnvelope(envelope, storage, envelope.activeId);
    if (!result.ok) enabled = false;
    emit(result.note);
    if (result.skipped.length > 0) {
      emit({ kind: 'skipped', names: result.skipped.map((p) => p.name) });
    }
  };

  return {
    get envelope() {
      return envelope;
    },
    get enabled() {
      return enabled;
    },
    update(mutate) {
      mutate(envelope);
      if (!enabled) return;
      if (timer !== null) timers.clearTimeout(timer);
      timer = timers.setTimeout(() => {
        timer = null;
        writeNow();
      }, WRITE_DEBOUNCE_MS);
    },
    flush() {
      if (timer !== null) {
        timers.clearTimeout(timer);
        timer = null;
      }
      if (!enabled) return null;
      const result = writeEnvelope(envelope, storage, envelope.activeId);
      if (!result.ok) enabled = false;
      emit(result.note);
      if (result.skipped.length > 0) emit({ kind: 'skipped', names: result.skipped.map((p) => p.name) });
      return result;
    },
    onNote(fn) {
      listeners.add(fn);
      while (buffered.length > 0) fn(buffered.shift()!);
      return () => listeners.delete(fn);
    },
  };
}

// ---------------------------------------------------------------------------
// The workspace: content projects by id, scratch projects by value.
// ---------------------------------------------------------------------------

export type ProjectKind = 'example' | 'tour' | 'scratch';

/**
 * One row of the workspace. The sidebar, the page's embedded catalogue blob and
 * the "Open in playground" links all come from one `buildCatalogue` call, so
 * they cannot drift from each other or from the shipped content.
 */
export type CatalogueGroup = 'Introduction' | 'Building blocks' | 'Advanced' | 'Tour';

/**
 * The heading each example level sits under. The levels are a content
 * judgement and the headings are a reader-facing label, so the two are mapped
 * here rather than being the same string — renaming a heading must not mean
 * rewriting fifteen content entries.
 */
export const GROUP_OF_LEVEL: Record<ExampleLevel, CatalogueGroup> = {
  intro: 'Introduction',
  medium: 'Building blocks',
  advanced: 'Advanced',
};

/**
 * Every group the workspace can show, shallow end first and the tour last.
 * The sidebar iterates this rather than a literal pair, so adding a level
 * cannot leave a group of examples unreachable in the picker.
 */
export const CATALOGUE_GROUPS: readonly CatalogueGroup[] = [
  'Introduction',
  'Building blocks',
  'Advanced',
  'Tour',
];

export interface CatalogueItem {
  id: PickId;
  label: string;
  group: CatalogueGroup;
  source: string;
  /** The chip faces the content gives its module files, by file name. */
  faces?: Record<string, FaceEntry>;
}

export function buildCatalogue(
  examples: readonly { slug: string; title: string; level: ExampleLevel; source: string; faces?: Record<string, FaceEntry> }[],
  tour: readonly { title: string; source: string; faces?: Record<string, FaceEntry> }[],
): CatalogueItem[] {
  // Grouped by level rather than taken in file order, so the catalogue stays
  // tiered even if the content array is ever reordered.
  const tier = (level: ExampleLevel) =>
    examples
      .filter((e) => e.level === level)
      .map((e) => ({
        id: `example:${e.slug}`,
        label: e.title,
        group: GROUP_OF_LEVEL[level],
        source: e.source,
        ...(e.faces ? { faces: e.faces } : {}),
      }));
  return [
    ...tier('intro'),
    ...tier('medium'),
    ...tier('advanced'),
    ...tour.map((t, i) => ({
      id: `tour:${i + 1}`,
      label: `${i + 1}. ${t.title}`,
      group: 'Tour' as const,
      source: t.source,
      ...(t.faces ? { faces: t.faces } : {}),
    })),
  ];
}

/** What a fresh project starts as. */
export const NEW_PROJECT_SOURCE = 'input a\nnot n(in=a)\noutput out(in=n.out)\n';

export function idKind(id: PickId): ProjectKind | null {
  if (id.startsWith('example:')) return 'example';
  if (id.startsWith('tour:')) return 'tour';
  if (id.startsWith('scratch:')) return 'scratch';
  return null;
}

/** `now` and `rand` are injected so a test is deterministic and no `crypto`
 *  global is required — `randomUUID` is absent on older Safari and on any
 *  non-secure origin. */
export function newScratchId(now: number, rand: () => number = Math.random): PickId {
  const salt = Math.floor(rand() * 0x100000).toString(36);
  return `scratch:${now.toString(36)}${salt}`;
}

/** `base`, or the first free `base N`. */
export function uniqueName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

export interface ScratchEdit {
  list: ScratchProject[];
  evicted: ScratchProject[];
  /** Refused for exceeding `MAX_SOURCE_BYTES`. Kept by the caller in memory,
   *  never written. */
  skipped: ScratchProject[];
}

/** Trim to `MAX_SCRATCH` by dropping the least recently updated, never `keep`. */
function trimToMax(list: ScratchProject[], keep?: PickId | null): { list: ScratchProject[]; evicted: ScratchProject[] } {
  const evicted: ScratchProject[] = [];
  const out = [...list];
  while (out.length > limits.scratch) {
    let oldest = -1;
    for (let i = 0; i < out.length; i += 1) {
      if (keep && out[i].id === keep) continue;
      if (oldest === -1 || out[i].updatedAt < out[oldest].updatedAt) oldest = i;
    }
    if (oldest === -1) break;
    evicted.push(out.splice(oldest, 1)[0]);
  }
  return { list: out, evicted };
}

export function createScratch(
  list: readonly ScratchProject[],
  init: { name: string; source: string; now: number; keep?: PickId | null; rand?: () => number },
): ScratchEdit & { created: ScratchProject | null } {
  const created: ScratchProject = {
    id: newScratchId(init.now, init.rand),
    name: uniqueName(init.name, list.map((p) => p.name)),
    source: init.source,
    updatedAt: init.now,
  };
  if (utf8Bytes(created.source) > limits.sourceBytes) {
    // Over the per-source cap at birth: report it rather than storing
    // something the next read would silently drop.
    return { list: [...list], evicted: [], skipped: [created], created: null };
  }
  const trimmed = trimToMax([...list, created], init.keep ?? created.id);
  return { ...trimmed, skipped: [], created };
}

export function duplicateScratch(
  list: readonly ScratchProject[],
  id: PickId,
  init: { now: number; rand?: () => number },
): (ScratchEdit & { created: ScratchProject | null }) | null {
  const source = list.find((p) => p.id === id);
  if (!source) return null;
  return createScratch(list, { name: source.name, source: source.source, now: init.now, rand: init.rand });
}

export function renameScratch(list: readonly ScratchProject[], id: PickId, name: string): ScratchProject[] {
  const trimmed = name.trim();
  if (trimmed === '') return [...list];
  return list.map((p) => (p.id === id ? { ...p, name: trimmed } : p));
}

export function deleteScratch(list: readonly ScratchProject[], id: PickId): ScratchProject[] {
  return list.filter((p) => p.id !== id);
}

/**
 * Record an edit. An over-size body is refused **at the source**: the list
 * comes back unchanged with the offending project in `skipped`, so nothing
 * over the cap ever reaches the envelope and no second fitting pass is needed.
 */
export function touchScratch(
  list: readonly ScratchProject[],
  id: PickId,
  source: string,
  now: number,
): ScratchEdit {
  const existing = list.find((p) => p.id === id);
  if (!existing) return { list: [...list], evicted: [], skipped: [] };
  if (utf8Bytes(source) > limits.sourceBytes) {
    return { list: [...list], evicted: [], skipped: [{ ...existing, source }] };
  }
  return {
    list: list.map((p) => (p.id === id ? { ...p, source, updatedAt: now } : p)),
    evicted: [],
    skipped: [],
  };
}

/** The text behind an id: a catalogue entry's shipped source, or a scratch
 *  project's stored one. Null when the id names neither. */
export function resolveSource(
  id: PickId,
  catalogue: readonly CatalogueItem[],
  scratch: readonly ScratchProject[],
): string | null {
  const item = catalogue.find((c) => c.id === id);
  if (item) return item.source;
  const project = scratch.find((p) => p.id === id);
  return project ? project.source : null;
}

export type LoadOutcome =
  | { kind: 'share'; source: string; key: ShareKey }
  | { kind: 'pick'; id: PickId; source: string }
  | { kind: 'active'; id: PickId; source: string }
  | { kind: 'default'; id: PickId; source: string };

/**
 * What to open, walked one rule at a time: a share fragment, then a `#pick=`,
 * then the project the reader last had open, then the first catalogue entry.
 *
 * Each failure falls through to the NEXT rule rather than straight to the
 * default, which is why the hash intent keeps every key it found instead of
 * resolving to one.
 */
export function resolveInitial(input: {
  intent: HashIntent;
  decoded: DecodeResult | null;
  env: PlaygroundEnvelope;
  catalogue: readonly CatalogueItem[];
  defaultId: PickId;
}): { outcome: LoadOutcome; note: string | null; refused: boolean } {
  const { intent, decoded, env, catalogue, defaultId } = input;
  // A link refused for its size says so, and says what is open in its place:
  // the page shows that sentence where the reader cannot miss it.
  const refused = Boolean(decoded && !decoded.ok && decoded.reason === 'too-large');
  const unread = decoded && !decoded.ok && decoded.reason === 'too-large' ? tooLargeMessage(decoded) : null;
  const lost = (opened: string) => (unread ? `${unread} ${opened[0].toUpperCase()}${opened.slice(1)} is open instead.` : `That share link could not be decoded; opened ${opened} instead.`);
  const hadIntent = Boolean(intent.src || intent.pick || (intent.unknown && intent.unknown.length > 0));
  let failed = false;

  if (intent.src) {
    if (decoded && decoded.ok) {
      return { outcome: { kind: 'share', source: decoded.source, key: decoded.key }, note: null, refused: false };
    }
    failed = true;
  }

  if (intent.pick) {
    const source = resolveSource(intent.pick, catalogue, env.scratch);
    if (source !== null) {
      return {
        outcome: { kind: 'pick', id: intent.pick, source },
        note: failed ? lost('the linked example') : null,
        refused,
      };
    }
    failed = true;
  }

  if (env.activeId) {
    const source = resolveSource(env.activeId, catalogue, env.scratch);
    if (source !== null) {
      return {
        outcome: { kind: 'active', id: env.activeId, source },
        note: failed || (intent.unknown && intent.unknown.length > 0)
          ? (intent.src
              ? lost('the last project')
              : 'Unknown example id in the link; opened the last project instead.')
          : null,
        refused,
      };
    }
    failed = true;
  }

  const fallbackId = catalogue.some((c) => c.id === defaultId) ? defaultId : (catalogue[0]?.id ?? defaultId);
  return {
    outcome: {
      kind: 'default',
      id: fallbackId,
      source: resolveSource(fallbackId, catalogue, env.scratch) ?? '',
    },
    note: hadIntent
      ? (intent.src && failed
          ? lost('the first example')
          : 'Unknown example id in the link; opened the first example instead.')
      : null,
    refused,
  };
}
