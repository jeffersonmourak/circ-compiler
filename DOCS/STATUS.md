# STATUS — playground workbench and gallery redesign

One entry per shipped slice, oldest first. The plan is `DOCS/PLANS_PROMPT.md`; the decisions are `DOCS/decisions/playground-workbench.md`.

## 2026-12-17 — Phases 0, 1, 2, 6 — the frame and the Bench

**What shipped:** `/playground` renders the new grid, and the Data card, Clock card, memory column, chip faces and engine setting live in a resizable Bench column with scroll-following tabs, folding sections, a pin filter and bit cells up to eight bits. Envelope version 3 through `migrateV2`.
**Files touched:** `site/src/components/Playground.astro`, `site/src/styles/global.css`, `site/src/utils/playground-store.ts`, `site/src/scripts/bench.ts`, `site/src/scripts/data-view.ts`; `site/src/scripts/data-panel.ts` deleted.
**Tests:** added `site/test/bench.test.ts`, bit-cell cases in `site/test/data-view.test.ts`, the Bench case in `site/test/island-smoke.test.ts`; ran `bun run build`, `bun test`, `bun run typecheck`, `bun run bundle`; pass, apart from the two failures noted in the last entry.
**Next slice:** bottom panel and rail.
**Notes:** Escape no longer folds a Bench section. The view order stays Schematic, Live, Truth.

## 2026-12-17 — Phases 3, 4 — bottom panel, rail and side panels

**What shipped:** Console and Problems as tabs of one bottom panel that stays under every view; a rail opening Library, Agent and Settings as a push panel; Docs and Gallery links at the rail's foot.
**Files touched:** `site/src/components/Playground.astro`, `site/src/styles/global.css`, `site/src/utils/playground-store.ts`.
**Tests:** the Problems and rail case in `site/test/island-smoke.test.ts`, updated `site/test/app-layout.test.ts` and `site/test/playground-store.test.ts`; same commands; pass.
**Next slice:** mobile.
**Notes:** Library closes after a project is picked. Connect agent sits in the Agent panel.

## 2026-12-17 — Phase 7 — one region at a time below 800px

**What shipped:** five region tabs in the status line's track, the rail as a More sheet, 44px targets, an eight-bit pin as two rows of four.
**Files touched:** `site/src/components/Playground.astro`, `site/src/styles/global.css`.
**Tests:** the region-tab and More case in `site/test/island-smoke.test.ts`; same commands; pass.
**Next slice:** gallery.
**Notes:** Problems is a tab of the Console region on a phone, not a separate sheet.

## 2026-12-17 — Phase 8 — gallery

**What shipped:** `/gallery` as a searchable, filterable grid whose cards expand in place into source, preview and a live simulation with one value per root pin, a `.wasm` download and previous/next.
**Files touched:** `site/src/pages/gallery.astro`, `site/src/scripts/gallery.ts`, `site/src/components/LiveCanvas.astro`, `site/src/scripts/pin-line.ts`, `site/src/styles/global.css`.
**Tests:** added `site/test/gallery.test.ts`, `site/test/gallery-page.test.ts`, `pinChips` in `site/test/pin-line.test.ts`; updated `site/test/canvas-memory.test.ts`, `site/test/app-layout.test.ts`; same commands; pass.
**Next slice:** sweep.
**Notes:** thumbnails are live canvases in `thumbnail` mode. The expanded card's pin chips show values and do not toggle; pins are toggled on the canvas. No Reset button on the card.

## 2026-12-17 — Phases 5, 9 — stage states, Library delete, record

**What shipped:** the Library's delete asks in place with Delete and Keep; the view bar scrolls on a narrow stage; decisions written; `DOCS/sim-protocol.md`, `DOCS/chip-faces.md` and `DOCS/dev-playground.md` name the new surfaces.
**Files touched:** `site/src/components/Playground.astro`, `site/src/styles/global.css`, `DOCS/decisions/playground-workbench.md`, `DOCS/decisions/index.md`.
**Tests:** the confirm-box assertions in `site/test/island-smoke.test.ts`; `bun test` 867 pass, 2 fail.
**Next slice:** none. Every phase is shipped; the archive per `DOCS/prompts/ARCHIVE.md` waits for the maintainer to ask for it.
**Notes:**
- The two `bun test` failures (`webStreamsCodec > is null where the globals are absent`, `the cap > a short link that inflates past the store's limit…`) fail the same way on `main` in the container this was built in; neither file is touched here.
- `zig build test-all` was not run: no Zig toolchain in that container, and nothing outside `site/` and `DOCS/` changed.
- Phase 5's states (truth over the cap, the Logisim notice, the version mismatch, the last-good-build line, the share refusal) keep the presentation they had; they were checked in the new frame and not redrawn to the boards.
- `--ink2` and `--border-strong` from the boards did not become tokens; the build uses `--muted` and `--border`.
