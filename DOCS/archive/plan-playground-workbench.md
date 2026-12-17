# Archived plan: playground-workbench

**Canonical commit:** `64e814bfb6e21b1c6020b12cc28ad4e642866c93` (`64e814b docs: record the playground workbench and gallery decisions`)
**Archived on:** 2026-12-17
**Plan duration:** 2026-12-17 → 2026-12-17

> This file is a highlight view. The full plan prompt and every STATUS entry are preserved in the commit referenced above. Check that commit out (`git show 64e814bfb6e21b1c6020b12cc28ad4e642866c93:DOCS/PLANS_PROMPT.md`, `…:DOCS/STATUS.md`) when you need the unabridged source. The plan had no per-phase files; its phase index lived in the plan prompt.

## Goal & scope

`/playground` and `/gallery` were redrawn from a set of design boards kept on a design canvas outside the repository. The playground kept every feature and moved them into one fixed frame: a top bar, a left rail that opens a push side panel (Library, Agent, Settings), the editor, the stage (Schematic, Live, Truth), a bottom panel with Console and Problems tabs, and a right **Bench** holding what drives or dresses the running circuit (Pins, Clock, Memory, Faces, Engine). Below 800px the frame shows one region at a time. The gallery became a searchable, filterable grid of cards that expand in place.

Anchors that constrained the work:

- One `SimSession`, many faces: the Bench re-homes controls and adds no second path to the simulator.
- New rules stay scoped to `[data-layout='app']`; colours and fonts are existing tokens only (`site/test/bench-tokens.test.ts`, `site/test/circ-tokens.test.ts`).
- Storage moves once, by migration; `STORE_KEY` stays `circ.playground.v1`.
- The agent contract (`site/src/scripts/playground-contract.ts`) and share-link `&ui=` tokens keep their shapes and meanings.
- No compiler or `circ-renderer` change. Publishing circuits from the gallery was out of scope.

## Phase-by-phase highlights

### Phases 0, 1, 2, 6 — the frame and the Bench

The new grid, with the Data card, Clock card, memory column, chip faces and engine setting moved into one Bench column.

- Frame rows `48px minmax(0, 1fr) var(--pg-term-h, 36px) 24px`; body columns `64px auto var(--pg-source-w, 480px) 1px minmax(0, 1fr) 1px var(--pg-bench-w, 288px)`; both strings held by `site/test/app-layout.test.ts`.
- `aside.pg-bench` with `BENCH_SECTIONS = ['pins','clock','memory','faces','engine']`: folding sections under tabs that follow the scroll (`activeSection`, `matchesFilter`, `filterSummary` in `site/src/scripts/bench.ts`). Memory shows only for a circuit with `rom`/`ram`.
- Bit cells for inputs of 1 to 8 bits beside the value field (`DataRow.bits`, `BIT_CELL_MAX = 8`, `toggleBit` in `site/src/scripts/data-view.ts`); wider inputs keep the field only; outputs show the value only.
- A second `createSplitter` for the Bench: `layout.benchWidth`, `DEFAULT_BENCH_WIDTH = 288`, `MIN_BENCH_WIDTH = 240`, at most 720, stage reserve 320px.
- `STORE_VERSION = 3` through `migrateV2`: `dataPanel` and `footer` removed, `dataOpen: true`, an open footer mapped to `side: 'settings'` or `panel: 'problems'`.
- `site/src/scripts/data-panel.ts` and its test deleted with the floating card's drag code.
- Deviations: Escape no longer folds a Bench section. A later pass against the boards put the views in the boards' order (Live, Schematic, Truth) and added `--pg-ink` and `--pg-line` for the boards' `--ink2` and `--border-strong`; see `DOCS/decisions/playground-workbench.md`.

### Phases 3, 4 — bottom panel, rail and side panels

Console and Problems in one panel; the project list, agent connection and settings as rail panels.

- `PANEL_TABS = ['console','problems']`; the terminal line is 36px collapsed and stays under every view, Schematic included; the counts in the line open Problems.
- `SIDE_PANELS = ['library','agent','settings']` in one `aside.pg-side` that takes a column; Docs and Gallery links at the rail's foot.
- Library is the project tree with search; a delete asks in place (`.pg-switch-confirm`, Delete and Keep) and no longer disarms after four seconds.
- Deviations: Library closes after a project is picked; the agent hand-off (Copy handoff prompt) sits in the Agent panel.

### Phase 5 — stage states

The truth-over-cap, Logisim, version-mismatch, last-good-build and share-refusal states were checked in the new frame and kept the presentation they had; they were not redrawn to the boards. The view bar scrolls on a narrow stage instead of cutting a view's tools off.

### Phase 7 — mobile

- Under `(max-width: 800px)` one region shows, named by `.pg[data-mtab]`, chosen from five `.pg-mtab` buttons in the status line's track: Code, Circuit, Bench, Console, Library.
- The rail becomes a sheet opened by `.pg-more`; targets are at least 44px; an 8-bit pin's cells wrap to two rows of four.
- Deviation: Problems is a tab of the Console region, not a separate sheet.

### Phase 8 — gallery

- `site/src/pages/gallery.astro`: cards with a live thumbnail, pin and line counts and feature tags; search, tier and feature filters; `/gallery#<slug>` opens a card.
- Expansion in place by `grid-auto-flow: row dense`: the panel follows its card in the markup and spans every column.
- `site/src/scripts/gallery.ts`: `tagsOf`, `factsOf`, `factsLine`, `sizeLabel`, `matchesCard`, `countLabel`, `neighbour`.
- `LiveCanvas.astro` gained `values="chips"` over `pinChips` in `site/src/scripts/pin-line.ts`.
- `/gallery` ships 2.9 KB of gzipped script against a 10 KB ceiling.
- Deviations: the expanded card's pin chips are read-outs and there is no Reset; on a phone a large circuit is shrunk to fit rather than panned.

### Phase 9 — sweep and record

- Decisions in `DOCS/decisions/playground-workbench.md`; `DOCS/sim-protocol.md`, `DOCS/chip-faces.md` and `DOCS/dev-playground.md` name the new surfaces.
- Tests added: `site/test/bench.test.ts`, `site/test/gallery.test.ts`, `site/test/gallery-page.test.ts`, and cases in `island-smoke`, `data-view`, `pin-line`, `playground-store`, `app-layout`, `canvas-memory`.

## API surface frozen by the plan

No diagnostic code, runtime export or CLI flag changed. Site surfaces other code now leans on:

- Envelope: `STORE_KEY = 'circ.playground.v1'`, `STORE_VERSION = 3`; fields `layout.benchWidth`, `bench.collapsed`, `panel`, `side`, `dataOpen`; removed `dataPanel`, `footer`.
- Constants: `BENCH_SECTIONS`, `PANEL_TABS`, `SIDE_PANELS`, `BIT_CELL_MAX`, `GALLERY_TAGS`.
- Selectors the smoke tests bind to: `.pg-bench`, `.pg-bench-tab[data-bench-tab]`, `.pg-bench-section[data-bench]`, `.pg-rail-btn[data-side]`, `.pg-side`, `.pg-drawer-tab[data-drawer-tab]`, `.pg-mtab[data-mtab]`, `.pg-more`, `.gal-card`, `.gal-x[data-for]`, `.gal-chip[data-level|data-tag]`.
- Bundle ceilings unchanged: `/playground` 122,880 gzip, other routes 10,240.

## Known papercuts carried forward

- Two `bun test` cases fail on `main` and here alike in the container the work was done in: `webStreamsCodec > is null where the globals are absent` and `the cap > a short link that inflates past the store's limit…`. Neither file was touched.
- `zig build test-all` was not run at sign-off (no Zig toolchain in that container); nothing outside `site/` and `DOCS/` changed.
- The stage states of Phase 5 still wear their old presentation.
- Gallery "Feedback" is a hand-kept slug list (`FEEDBACK_SLUGS` in `site/src/scripts/gallery.ts`); a new latch example must be added to it.
- The gallery's expanded card has no pin toggles outside the canvas and no Reset.
- A gallery thumbnail drawn at `cell={10}` can clip a long pin label inside its circle; that is the renderer's label fit.
- "Library stays open after a pick" was left as a possible setting.
- Publishing circuits (a Community tab) remains a sketch only.

## Decisions & specs that survived the plan

- `DOCS/decisions/playground-workbench.md` (new), indexed in `DOCS/decisions/index.md`.
- `DOCS/decisions/playground-bench.md` and `DOCS/decisions/playground.md`: the earlier frame and envelope decisions this plan builds on.
- `DOCS/sim-protocol.md` (browser section), `DOCS/chip-faces.md`, `DOCS/dev-playground.md`.
