# Compiler Architecture Decisions

This directory captures the architectural decisions guiding the `.circ` compiler — a CLI that consumes a `.circ` source file and produces a self-contained `.wasm` artifact simulating that specific circuit.

Each decision follows the format: **decision**, **rationale**, **alternatives**.

## Topics

### [compiler-pipeline.md](compiler-pipeline.md)
- Output artifact shape (single self-contained `.wasm` per circuit)
- Compilation pipeline (`.circ → topology binary → custom-section splice → .wasm`)
- IR shape: paired `circ.topology.v0.{min,full}` binary payloads
- Prebuilt runtime WASM embedded in the CLI via `@embedFile`
- Host protocol: `topology_alloc` + memcpy + `init()`

### [runtime-api.md](runtime-api.md)
- Settle-only `run()` semantics
- Initial state is implicitly `undefined`; `init()` does not pre-settle
- Pin identification by component ID (no separate pin-index space)
- Paired `getOutputValue` / `getOutputDefined` BigInt exports
- `setPin(id, value, defined)` symmetry with the output getters
- Pull-based, no `onStateChange` callback
- Topology section copied into linear memory at startup
- Deliberately omitted: `deinit`, `reset`, `stop`, `getStateSnapshot`, `getTopology`, `getPendingEvents`, `getFileInfo`, `freeBuffer`
- Native memories (engine kind + mode, cell planes, raw image format, replace-all load, the eight memory exports, topology v03 records, `--sim` preloads and verbs, tooling policy, `--inspect`)

### [compiled-engine.md](compiled-engine.md)
- A second engine beside the event engine, which stays the default
- Settled values after each step, nothing in between
- CHIP (Circ Hardware Intermediate Program): the compiler emits it as `circ.program.v0`, the runtime interprets it
- Loops ordered by the event engine's arrival times, guarded by a side-by-side test
- Ram sampling by path bounds; an overlap is a race
- Strict by default; the non-strict undefined-value fallback is provisional
- The sim protocol names the engine only when it is the compiled one; `--engine-strict`, `faults`
- The playground offers the compiled engine as a setting and runs it not strict; faults polled once a frame
- `libcirc.wasm` gzip budget raised to 215,000 bytes
- A glitch on a ram clock is a known divergence

### [language.md](language.md)
- Sub-circuits emit a flat topology binary at serialize time
- Source-path debug info lives in `circ.topology.v0.full`, not on `Component`
- Built-in primitives (`and`, `not`, `wire`, `led`, `output_pin`, `input_pin`) vs auto-imported macro family (`or`, `nand`, `nor`, `xor`, `xnor`)
- Import statement syntax (`import name "path"`)
- Circular imports are a hard error
- LEDs vs `output` declarations
- Multi-bit wires (17 decisions: width syntax, bit numbering, slice/concat, parametric sub-circuits, topology v02)
- Native memories (`rom`/`ram` declarations via `CallWidths`, contents are runtime configuration, edge rule, `E008` policy, `E017`/`E018`)

### [validation.md](validation.md)
- Hard errors vs warnings vs accepted
- Combinational loops are hard errors
- `--warnings-as-errors` flag for CI strictness
- Diagnostic format (location + message; snippets deferred)

### [cli.md](cli.md)
- Six invocation modes (`-o`, `--emit-zig`, `--inspect`, `--preview`, `--truth-table`, `--sim`) plus the stdin-driven `--analyze`
- Mode-specific flag gating (`--expand-macros`, `--format`, `--strict`, …)
- TypeScript `.d.ts` emission deferred
- No intermediate `zig build` subprocess; no build-directory override
- `--mem=<name>=<path>` is scoped to `--sim` and `--truth-table`

### [tooling.md](tooling.md)
- Parser generated straight to Zig by the maintainer's langlang fork (supersedes the Go c-archive bridge)
- Pin = the fork's tag `go/v0.0.13-zig.2`; skew signal = the generated header's runtime sha256
- Generated parser vendored in the repo
- Contract pinned before the switch (`Errors (n)` dump, recovery goldens, `expected-analyze`)
- Go retired in one cut-over

### [libcirc.md](libcirc.md)
- One wasm module, ten `circ_*` exports, JSON in / bytes-or-JSON out, status codes 0–5
- Overlay-first virtual file loading (no disk on freestanding)
- Library memory model (per-call arena, library-owned result, `memory.reset()`)
- `-Dwasm-optimize` governs both wasm builds
- The renderer follows the compiler, once, per topology version
- Playground artifacts are committed; the module runs in a Web Worker
- Not exported through libcirc (`--sim`, `--emit-zig`, `--inspect`)

### [playground.md](playground.md)
- The compile fast path resolves implicit builtins (usage-aware `.project_if_imports`; `--inspect` unchanged)
- The JavaScript budget is per page and gzip is the gate (`bun run bundle`, `bundle-budget.json`, the build-free CodeMirror tripwire)
- The editor is CodeMirror 6 with a hand-written StreamLanguage (six exact-pinned packages, no meta-package, no autocomplete/search)
- The editor chunk loads on idle, not on interaction (dynamic `import()` after paint, textarea fallback, ungated lazy chunk)
- One token table, two consumers (`circ-tokens.mjs` feeds the TextMate grammar and the CodeMirror tokenizer; `rom`/`ram` were the bug)
- The editor palette is derived from the shiki themes (one `TAG_SCOPES` table, last-scope-wins, the TextMate `fontStyle` split into real CSS properties)
- Analyze offsets are mapped in a pure module (byte columns + `SplitFile.startLine` → absolute UTF-16 offsets; both producers; the snapshot guard)
- The marker format does not fork; `joinFiles` is its inverse (`isFileName`, `joinConflicts`, `NamedFile`, the three normalisations)
- The last file is the root; reorder is how you change it (no root field, `rootOf` is position)
- One editor state per file is what makes undo per-file (state-per-file, the pure index registry, the theme fan-out)
- Diagnostics are mapped once per tab, and listed once overall (file-local offsets, the total mapper, the per-tab staleness guard)
- The playground is an `app` layout variant of `Base.astro` (one `data-layout` attribute, scoped rules, `min-height: 0`)
- The splitter is one custom property and a WAI-ARIA separator (intent versus rendered ratio, pointer capture, nullable key handling)
- One localStorage key, one schema-versioned envelope (`normalize` drops unknown keys, LRU eviction, retry once, session disable)
- The status bar is a pure function of one input record (fixed precedence, the label written only on a kind change)
- Two debounces, a sequence counter per stage (claimed at fire time, guarded at every await, last good output dimmed)
- A share link carries the source in the fragment, under two keys (`#src=` deflate, `#src0=` plain, an 8 KB cap, failures as values)
- A share link records the panels its sharer had open (`&ui=`, plain tokens under the same cap; opens and never closes, never starts the clock)
- A share link's engine (`compiled`) holds for the project it opens and is never saved
- The Clock panel's maximum is the engine's: 10 kHz on the event engine, 100 kHz on the compiled engine
- The fragment is scrubbed at parse time, before anything can read it (a classic inline script beats every deferred module; one-rule-at-a-time precedence)
- Scratch projects are flat, capped three ways, and never hold shipped text (ids for content, LRU eviction that spares the active project)
- The first edit forks a shipped example into your own project (fork on change, not on diff; a shared link arrives as your own project)
- The renderer exposes three host hooks, and the highlight reuses `hovered` (`onHover`, `setHighlight`, `getLayout`; two ids kept apart)
- Source and picture are joined by declared name, never by span (root file only, top-level boxes only, no snapshotted ranges)
- Settings are the envelope's sixth field, and the option names are the wire's (per-op projection, no second normaliser)
- One field is the truth-table cap, read by the pre-flight and by the request (decision 13's two enforcement points, merged)
- ROM images are session state, and the page refuses what the library would (same checks, same order; a ram gets no box)
- A live editor ships inert and shares one worker (touch-activated, one client per page, the editor chunk stays lazy)
- An expand link carries a reference when it can, and a source when it must (id while unedited; a told-about degrade over the cap)
- A face is attached to a module file, beside the project (`moduleFaces`, by file, nothing in the source; nested modules not visible yet)
- Face on and off is one switch per module (section control and double-click reconciled)
- The face key of a share link is plain text (`&face=`, sorted, defaults omitted, unknown ignored, no-face links unchanged)
- Content declares faces by file; a reader's choice overrides them (the `none` marker, `cardFaces`)
- The site's chip skin draws the face inside a plain shell
- A face that cannot bind keeps the plain box, and its message stays under it (wrapped to the box, refit after a section change)
- The share link cap is 16,384 characters, and it is checked on arrival too (decode-side cap, 32 KiB inflate bound, a banner for a refused link)

### [preview-layout.md](preview-layout.md)
- The parity contract is a JSON projection, not either side's native type (`dump_json.zig`, camelCase common subset, one golden per fixture-mode)
- The corpus invariants are the measurement of record (`invariants.zig`: I0–I3 per net over segments only, every fixture-mode listed; I0/I3 zero everywhere and I1/I2 zero outside multi-driven ports from Phase 3)
- Long edges get dummy nodes, and a leftward edge is a back edge (`layering.zig`: the old columns as layers, `k − 1` dummies per long edge, cycle and sink-leftward edges flagged `back`)
- Ordering is port-aware barycenter sweeps with integer arithmetic (`ordering.zig`: `(sum, count)` keys with the sink's port slot, rounds kept while `C` falls, transpose to a fixed point)
- Every node gets its own row, aligned to the port that feeds it (`coords.zig`: highest input port wins, pack with one gutter, dummies are wire rows, a lone out-wire pulls its source down, `insertSpacerRow`)
- Wires are routed per gap, on tracks, under a constraint graph (`channels.zig`: nets, left-edge tracks, doglegs and spacer rows, return lanes, demand-sized gaps, a counted fallback search)
- A macro port the topology cannot name is one port (collapse maps unnamed macro inputs onto `in`; I1/I2 exempt only where a port is multi-driven, I0/I3 asserted everywhere)

### [canvas-theme.md](canvas-theme.md)
- The renderer grows three hooks, and the site fills them (`fanOutMarker`, `TraceOptions.cornerRadius`, `LayoutOptions.rowGutter`; `grid` gone; one pin bump)
- The theme is three modules, and the skins take their sprites by injection (`circ-palette.mjs`, `circ-skins.mjs` with `makeSkins(assets)`, `circ-theme.mjs` as the entry)
- What a skin draws is pinned as an op log (`canvas-record.ts`, `circ-skins.test.ts`, one golden file per kind under `test/fixtures/skins/`)
- The handoff is tracked beside the plan (`DOCS/design/`, moved under `DOCS/archive/design/` at archive time)

### [playground-bench.md](playground-bench.md)
- The bench owns its chrome (the `app` variant renders no site nav or footer; a 48px nav and a 24px status line of the page's own)
- The handoff was tracked without duplicate files, then deleted on closure (preserved at the canonical commit in the playground-bench archive)
- The three terminal tokens stay site-local, and all three already exist (`--term-ok`, `--term-echo`, `--danger`; `--pg-dot` beside them)
- The source column is the splitter, in pixels (`--pg-source-w`, `unit: 'px'`, the hairline as the divider)
- The token guard is a source-text test (`bench-tokens.test.ts`: every colour and face in a `.pg-` rule is a token)
- The envelope moves to version 2 by migration, once (`migrateV1` on a literal version-1 fixture; `view`, `footer`, `layout.sourceWidth`)
- Settings live in the diagnostics footer (a 30px bar with the counts and the stats, the list as a grid, the form behind the gear; no `unicode | ascii` setting exists)
- The file strip is a switch, over the tree's state (36px, `role="tab"`, `+ file`; rename, delete and reorder stay in the tree)
- The view switch is three views and one panel (`view` and `dataOpen`; the Truth gate's reason in the toolbar note)
- The Live view adopts the renderer's zoom and pan (`viewport: 'parent'`, the modifier wheel, `cell 14 · 100% · fit`, a refit only when the reader has not navigated)
- Over the cap, the Truth view shows the rows the pins select (a scratch `SimSession` over the unknown pins; the live session read, never written; the gate blocks for errors only)
- A truth row drives the pins through the session (one `set` per column; the tint follows the session; every cell spelled by `formatPinValue`)
- The switcher is the tree, re-homed (Tour / Examples / Mine, name search, temporary search expansion, keyboard and focus contract, no reflow)
- A file import creates a scratch project (one `.circ`, duplicate-name numbering, the store's 32 KiB cap and eviction, one read at a time)
- The Data panel keeps a position per project (pointer threshold/cancel, keyboard steps, clamp on render, version-2 position map)
- The Data card and canvas share the session being built (one pending build per artifact, controls rebound by session identity, deferred restore)
- The narrow Data panel joins the page flow (static card, no right reserve or grip, automatic stacked tracks; coalesced desktop refit)
- The drawer is a resizable row with two columns (saved pixel height, console header, 560px memory column, focus and Escape contract)
- The memory grid marks the address net's value (topology addr source, unknown/implied/addressed/editing states, wide-word scrolling, image provenance)
- Memory controls reuse the settings and session paths (delegated base radios, existing image/write actions, redraw on jump, panel-named protocol copy)
- Editor preferences reconfigure every file (saved wrapping, font size and tab/indent size; preserved text, selection and undo; no compile on preference changes)
- The active editor file is the playground entry point (sibling imports retained, matching canvas/pins/source links, immediate invalidation of previous-file replies)
- ROM images belong to source declarations (project/file ownership, bounded persistence, imported-instance preloads and matching scratch Truth rows)

### [playground-workbench.md](playground-workbench.md)
- One frame: rail, push side panel, source, stage, Bench
- The Bench: Pins, Clock, Memory, Faces, Engine as folding sections under scroll-following tabs
- Bit cells up to eight bits with the value beside them; outputs show the value only
- A resizable Bench, `layout.benchWidth`
- Envelope version 3 by `migrateV2`
- Console and Problems in one bottom panel
- Library, Agent and Settings as rail panels; delete asks in place
- One region at a time below 800px
- Gallery cards that expand in place by dense grid placement; live thumbnails

### [home-page.md](home-page.md)
- The home-page handoff is tracked without unused fonts and stale site code
- `LiveCanvas` adds source, values and parent-fit surfaces only when requested
- `.home-` and `.lc-` rules join the existing source-text token guard
- Root pin values are formatted by a renderer-free pure module
- The hero reports the renderer's real all-low boot state
- The preview section frames the existing figure without changing the gallery component
- The landing Markdown twin follows visible sections and shares their headings
- Gallery tiles derive metadata and memory images from shipped examples
- Thumbnail canvases retain fixed cell sizes, defer mounting and live inside single links
- Sections and the install row stack under 800px without rebuilding simulations
- Browser checks complement structural tests; reviewed user layout and copy changes are recorded explicitly

### [agent-playground.md](agent-playground.md)
- One typed registry serves native WebMCP and the external page API
- Native registration is optional, feature-detected, and abort-scoped
- Page lifetime, revisions, sessions, and bounded retained results are explicit
- Browser-local computation and connected-agent disclosure remain separate boundaries

## Conventions

- Decisions use `###` headings inside topic files.
- Each decision is small (decision / rationale / alternatives, ~15 lines).
- No numbering — decisions are referenced by their quoted heading text. The multi-bit fold inside `language.md` is numbered §1–§17 only because it lifted the stage numbering from `DOCS/archive/plan-multi-bit-language.md` verbatim.
- The runtime principle of "few dependencies, Zig-only" applies across every decision unless explicitly noted.
