# Plan Prompt — Playground Workbench and Gallery Redesign

## What Is Being Built

`/playground` and `/gallery` are redrawn to the "Redesign v1" boards of the CIRC BASE design canvas. The playground keeps every feature it has today and moves them into one fixed frame: a top bar, a left rail that opens a push side panel (Library, Agent, Settings), the editor with file tabs, the stage (Live, Schematic, Truth), a bottom panel with Console and Problems tabs, and a right **Bench** that holds everything that drives or dresses the running circuit (Pins, Clock, Memory, Faces, Engine). Below 800px the same parts become five bottom tabs (Code, Circuit, Bench, Console, Library) and a More sheet. The gallery becomes a searchable, filterable card grid whose cards expand in place.

Why now: today's bench spreads the same controls over a floating Data card, a floating Clock card, a memory column inside the console drawer, a settings form in the editor footer and a project popover. Circuits with many pins (the SAP-1) outgrow the floating Data card, and chip faces just added a fifth settings group to a form that was already crowded (`site/src/components/Playground.astro:180-210`).

Definition of done:

- Every v1 board has a matching state in the built site, in light and dark, at 1440px and 390px wide.
- No feature of the current playground is lost. The state list is the 22 base boards of the design canvas plus chip faces and the share-link refusal banner.
- A saved `circ.playground.v1` envelope of version 2 opens in the new layout with its projects, images, faces and settings intact.
- All 36 `circ_*` agent tools return the same results as before; only the surfaces they name move.
- `bun test`, `bun run typecheck`, `bun run build` and `bun run bundle` pass in `site/`, with `/playground` under its ceiling in `site/bundle-budget.json`. `zig build test-all` still passes (the compiler is not touched).

Not in this initiative: publishing circuits from the gallery (the "Community" board is a future sketch, labelled as such), any compiler or `circ-renderer` change, and new simulation features.

## Tech Stack

- Astro 5 static site under `site/`, TypeScript, bun as package manager and test runner (`bun test`, happy-dom).
- One island: `site/src/components/Playground.astro` (6,477 lines: markup to line 440, then one script). Its logic already lives in modules under `site/src/scripts/` and `site/src/utils/`.
- Styles: `site/src/styles/global.css` (2,762 lines); bench rules are scoped to `[data-layout='app']`, stamped by `site/src/layouts/Base.astro:91`.
- CodeMirror 6 for the editor; `circ-renderer` pinned at `5582800` for the Live canvas; `libcirc.wasm` for compile, preview, truth table and analysis.
- Persistence: `localStorage` envelope, `STORE_KEY = 'circ.playground.v1'`, `STORE_VERSION = 2` (`site/src/utils/playground-store.ts:20-21`).
- Bundle gate: `bun run bundle` against `site/bundle-budget.json` (`/playground`: 368,640 raw, 122,880 gzip).

## Architectural Constraints

- **One session, many faces.** Every control drives the one `SimSession`; the Bench re-homes the Data, Clock and Memory controls and must not add a second path to the simulator (`DOCS/decisions/playground-bench.md`, "The Data card and canvas share the session being built").
- **The bench owns its chrome.** `Base.astro` keeps its `app` layout variant; new rules stay scoped to `[data-layout='app']`. Gallery rules stay on the default layout.
- **Design system tokens only.** Colours and fonts come from the site's existing custom properties. `site/test/bench-tokens.test.ts` and `site/test/circ-tokens.test.ts` guard this; extend them, do not bypass them. The design canvas adds two derived values (`--ink2`, `--border-strong`) as `color-mix` of existing tokens; decide in Phase 0 whether they become tokens.
- **Storage moves by migration, once.** New layout state is added to the envelope with defaults where it can be; anything that cannot default (the Data card position, the footer and drawer state it replaces) goes through one `migrateV2` to version 3, with a fixture like `site/test/fixtures/store/envelope-v1.json`.
- **The agent contract is frozen.** `site/src/scripts/playground-contract.ts` and the tool results in `site/src/scripts/agent-tools/` keep their shapes. `circ_set_view`, `circ_highlight` and `circ_set_workbench_settings` name surfaces; map the old surface names to the new panels rather than renaming them.
- **Share links are unchanged.** `&ui=` tokens such as `data`, `clock`, `pin:`, `hz:` (`site/src/utils/share-link.ts:12`) keep their meaning: `data` opens the Bench at Pins, `clock` at Clock.
- **No compiler or renderer change.** If a board needs something the renderer cannot do, record it and stop; do not patch `node_modules`.
- **Bit cells, not switches.** A 1-bit pin is a `1`/`0` cell. Pins up to 8 bits show cells; wider pins show a value field and a "Bits" button, collapsed by default. Multi-bit outputs show the value only. On touch, an 8-bit pin wraps into two rows of four and every control is at least 44px.
- **Chip faces live in the Bench**, not in Settings, with the same data and messages as `site/src/scripts/chip-faces.ts`.
- Repository rules in `CLAUDE.md` apply: Conventional Commit titles with no phase prefixes, stage by path, propose every commit, no attribution trailers.

## Phase Index

| Phase | Name | What Ships |
|-------|------|-----------|
| 0 | Reference and frame | The design reference is recorded in the tree, the token decisions are made, and `/playground` renders the new grid (top bar, rail, editor, stage, bottom panel, Bench column, status line) with today's controls still working inside it; layout guards updated. |
| 1 | Bench: Pins | The Bench replaces the floating Data card: section tabs with scroll highlight, collapsible sections, pin filter, bit cells, the 8-bit rule, value-only outputs, bin/hex/dec, Reset; envelope migrated to version 3; `data-panel.ts` drag code removed. |
| 2 | Bench: Clock, Memory, Engine | The Clock card, the drawer's memory column and the engine setting move into Bench sections, including the clock-running and compiled-engine-fault states; the drawer no longer has a memory column. |
| 3 | Bottom panel | Console and Problems share one bottom panel (36px collapsed); diagnostics leave the editor footer; the footer keeps counts only. |
| 4 | Rail and side panels | Library replaces the switcher popover as a push panel with search, per-file rename and delete (inline confirm), new and import; Settings and Agent become panels; Docs and Gallery links sit at the rail's foot. |
| 5 | Stage states | Truth over the cap (filtered and refused) with the "held" column and raise-cap action, the Logisim notice as a stage state, the version-mismatch state, the last-good-build banner, and the share-link refusal alert under the top bar. |
| 6 | Bench: Faces | The Chip faces form moves from Settings into a Faces section and tab, with the port map, options, Show and the binding error per module file. |
| 7 | Mobile | Below 800px: header, five bottom tabs, More sheet, Problems sheet, touch sizes, the two-rows-of-four pin rule and the Bench end spacer. |
| 8 | Gallery | Search, tier and feature filters, the card grid, in-place expansion (source, preview, live simulation, pin chips, `.wasm` download, previous/next), the mobile list, and dark. |
| 9 | Sweep and record | Every board checked against the build in both themes and both widths, keyboard and announcement review, bundle and test gates, decisions written to `DOCS/decisions/`, archive per `DOCS/prompts/ARCHIVE.md`. |

Phases are ordered by dependency, not by priority. Each phase must be fully shippable before the next begins.

## Working Loop

The execution agent follows this loop every session without exception:

### On Cold Start

1. Read this file (`DOCS/PLANS_PROMPT.md`) in full.
2. Read `DOCS/STATUS.md` (if it exists). The latest entry defines what was last shipped and what comes next.
3. Run `git log --oneline -10` and `git status`. If STATUS claims a slice is committed but it does not appear in `git log`, the human has not committed yet — **do not begin a new slice**. Stop and say so.
4. Read the active phase plan (`DOCS/PLANS/PHASE_<N>_<name>.md`) for the current phase.
5. Implement the next slice per the phase plan. Do not start a second slice until the first is reviewed and committed.

### Each Slice

1. Implement the full slice as specified. Do not stop mid-slice.
2. Run the project's test command for the affected modules (`bun test`, `bun run typecheck`, `bun run build`, `bun run bundle` in `site/`). Do not ship a slice that breaks the suite.
3. Append a STATUS entry (template below).
4. Stage the slice's files (`git add <files>`).
5. Display the proposed commit message and **stop**. Wait for explicit human approval before running `git commit`. Do not begin the next slice until the commit is confirmed and made.

### Git Rules

- Read-only git commands (`status`, `log`, `diff`) are encouraged for situational awareness.
- **Committing:** At the end of a slice — and only at the end of a slice — the agent stages the slice's files (`git add <files>`), then displays the full proposed commit message to the human and waits for explicit approval before running `git commit`. Staging first lets the human inspect the diff in any git client before approving. Do not commit without that confirmation.
- Do **not** push, force-push, amend, rebase, reset, delete branches, or run any other write `git` or `gh` command under any circumstances.

## STATUS Entry Template

Append to `DOCS/STATUS.md` at the end of every slice. Never overwrite or edit prior entries.

```
## YYYY-MM-DD — Phase N — <slice title>

**What shipped:** <one or two sentences>
**Files touched:** `<file>`, `<file>`
**Tests:** added <names>, ran `<command>`, result <pass/fail>
**Next slice:** <one sentence>
**Notes:** <anything the next session needs that isn't obvious from the code>
```

## Recurring Traps

- **The design system's base styles reach every element.** `* { box-sizing: border-box }`, `main { max-width: 1100px; margin: 0 auto }`, `p { max-width: var(--measure) }` and the `pre` padding and border apply inside the bench and the gallery. The design boards were drawn with those rules overridden; build each part against the real stylesheet and check widths, do not copy pixel sizes from a board blindly.
- **The boards are pictures of states, not markup to paste.** They use inline styles and fixed sizes. Take structure, spacing and wording from them; take class names, behaviour and accessibility from the existing code.
- **Board wording that is not in the code.** The pin list on the "many pins" boards, the community authors, and the sentence "Your last project is open instead" on the share-refusal alert are placeholders. Use the strings the code already produces (`site/src/utils/share-link.ts:271-272`, `site/src/scripts/settings-drawer.ts:83-88`).
- **Two things differ from today on purpose.** Each file row in the Library has its own rename and delete buttons, and delete confirms with an inline Delete/Keep box rather than "press Delete again". Both need new tests in `site/test/workspace.test.ts` and `site/test/ws-tree.test.ts`.
- **Five Bench tabs are tight at 288px.** Only Pins carries a count when Faces is present.
- **Narrow is 800px in two places.** `Playground.astro:1569` and `:3619` both query `(max-width: 800px)`, and seven rules in `global.css` do too. Phase 7 replaces the narrow layout; change them together.
- **The Data card reserves 344px of the stage.** Removing the card removes that reserve; the Live canvas fit (`refitIfIdle`) must be re-measured once the Bench is a real column.
- **Schematic hides the terminal row today.** Decide in Phase 3 whether the bottom panel stays in Schematic; the boards keep it.
- **Faces show only on chips of the entry file**, and only on the Live canvas (`DOCS/chip-faces.md`, "Limits"). The Faces section lists every file but the entry file.
- **The gallery mounts a `LiveCanvas` per card today** (`site/src/pages/gallery.astro:57`). The v1 grid shows a thumbnail per card and one live simulation in the expanded card; decide in Phase 8 whether thumbnails are live canvases or build-time pictures, and keep `/gallery` near its current bundle baseline.
- **`/playground` is at 137 KB raw against a 360 KB ceiling** as of the last archive. Removing `data-panel.ts` drag code and the popover should offset the new panels; check `bun run bundle` every slice.

## Open Decisions for the Human

Answer these before Phase 0 is planned in depth:

1. **Where the design reference lives.** The earlier bench initiative tracked its handoff under `DOCS/design/` and deleted it at archive. The v1 boards are in a private design canvas. Export the board files into `DOCS/design/` for the length of the initiative, or keep them only in the canvas and work from screenshots?
2. **Branching.** One long-lived `playground-workbench` branch with stacked PRs per phase, as earlier initiatives did, or one PR per phase straight to `main`? The gallery (Phase 8) is independent and could ship first.
3. **Desktop Bench width.** The boards use 288px, fixed. Should it be resizable like the source column (`site/src/scripts/splitter.ts`)?
