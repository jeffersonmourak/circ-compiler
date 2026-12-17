import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Doc = {
  /** Stable public knowledge/document identity. */
  key: 'language' | 'getting-started' | 'circuit-format' | 'wasm-api' | 'preview' | 'sim-protocol' | 'compiled-engine' | 'chip-faces' | 'agent-playground';
  /** Filename inside `../../DOCS/`, relative path. */
  src: string;
  /** Output path under `src/pages/` (drives the HTML route). */
  dst: string;
  /** Human title; rendered as the page H1 in both HTML and the `.md` twin. */
  title: string;
  /** One-sentence description; rendered as the lede + the twin's blockquote. */
  description: string;
};

export const docs: Doc[] = [
  {
    key: 'language',
    src: 'language.md',
    dst: 'reference.md',
    title: 'Language Reference',
    description: 'The full reference for the circ digital-logic language.',
  },
  {
    key: 'getting-started',
    src: 'getting-started.md',
    dst: 'reference/getting-started.md',
    title: 'Getting Started',
    description: 'Install the compiler, write your first circuit, and drive it from Node.',
  },
  {
    key: 'circuit-format',
    src: 'circuit-format.md',
    dst: 'reference/circuit-format.md',
    title: 'Circuit File Format',
    description: 'The .circ language: declarations, ports, components, and built-ins.',
  },
  {
    key: 'wasm-api',
    src: 'wasm-api.md',
    dst: 'reference/wasm-api.md',
    title: 'WASM Runtime API',
    description: 'The export and import contract for every compiled .wasm artifact.',
  },
  {
    key: 'preview',
    src: 'preview.md',
    dst: 'reference/preview.md',
    title: 'ASCII Preview',
    description: 'Render circuits as deterministic ASCII schematics with --preview.',
  },
  {
    key: 'sim-protocol',
    src: 'sim-protocol.md',
    dst: 'reference/sim-protocol.md',
    title: 'Simulation Protocol',
    description: 'The line-oriented protocol for driving circ simulations and memory.',
  },
  {
    key: 'compiled-engine',
    src: 'compiled-engine.md',
    dst: 'reference/compiled-engine.md',
    title: 'The Compiled Engine',
    description: 'The faster engine that gives settled values only: what it computes, its faults, and where it differs from the event engine.',
  },
  {
    key: 'chip-faces',
    src: 'chip-faces.md',
    dst: 'reference/chip-faces.md',
    title: 'Chip Faces',
    description: 'Show a module on the Live canvas as a display: the three faces, attaching one, the port map, and share links.',
  },
  {
    key: 'agent-playground',
    src: 'agent-playground.md',
    dst: 'reference/agent-playground.md',
    title: 'Agent Playground',
    description: 'Set up a browser agent to discover, author, simulate, inspect, and hand off circ playground projects.',
  },
];

/**
 * Canonical production URL of the site, without trailing slash.
 *
 * Used by `build-llm-mirror.ts` to emit absolute links inside the `.md` twins
 * so a consumer that fetches one twin can follow the rest of the docs.
 */
export const SITE_URL = (process.env.SITE_URL ?? 'https://circ-lang.org').replace(/\/+$/, '');

/**
 * Astro `base` mirror — same logic as `astro.config.mjs`. Normalised to end in
 * `/` so callers can string-concatenate without thinking about it.
 */
export const BASE_PATH = (process.env.BASE_PATH ?? '/').replace(/\/?$/, '/');

const here = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the canonical `DOCS/` directory inside the repo. */
export const DOCS_DIR = resolve(here, '..', '..', '..', 'DOCS');

/** Absolute path to `site/src/pages/`. */
export const PAGES_DIR = resolve(here, '..', '..', 'src', 'pages');

/** Absolute path to `site/public/` (deploys verbatim under the site root). */
export const PUBLIC_DIR = resolve(here, '..', '..', 'public');
