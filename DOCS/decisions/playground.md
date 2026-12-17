# playground

The entries below record the decisions of the playground-v2 initiative (the site's `/playground` as a workbench: editor, tabs, layout, workspace, source linking, settings, live editors). The fifteen decisions locked at plan time are in the playground plan prompt, archived at `DOCS/archive/plan-playground.md` and readable in full at `git show ead16a942f6fec53becd9679b01f6e09fa2f0801:DOCS/PLANS_PROMPT.md`; each phase appended the ones it exercised here as it shipped them. The library half of the browser story is in [libcirc.md](libcirc.md).

### The compile fast path resolves implicit builtins

**Decision.** `lib/libcirc/frontend.zig`'s `.project_if_imports` route — the compile and `--emit-zig` fast path — takes the project pipeline when the root declares an import **or** instantiates a built-in macro (`usesBuiltinMacro`: any `.unresolved_name` component in the single-module IR whose name is one of `or`, `nand`, `nor`, `xor`, `xnor`). A macro-free, import-free root still skips the import scan. The predicate scans the resolved IR rather than `ast_file.components[]`, so an anonymous nested instance (`wire w(in = xor(...).out)`) counts. `--inspect` stays `.single_module` and still reports `E001` for an unimported built-in; `tests/fixtures/expected-inspect/canonical_full_adder_root.txt` pins that.

**Rationale.** Preview, truth table, sim, and analyze already took the project route, so a single file using `xor` previewed and tabulated fine but returned `E001` from `circ_compile` — the playground's Simulate tab went empty for the tour's own half-adder once the reader deleted the import line the tour calls optional. One predicate fixes the library and the CLI together (both select the route through the same enum), adds no diagnostic (`W003` already skips implicit builtins), and keeps the perf guard: `stress_grid_10x10.circ` contains no macro and stays on the fast path.

**Alternatives.** A site-only hint (never produces an artifact); rewriting the request's `files` in the playground (forks the interchange format and breaks line mapping); `compile → .project` unconditionally (leaves the CLI on the old behaviour and needs a byte-equality spike between the two serializers); a new `options.route` key (unknown keys are status 2, so the site could not send it against the committed module).

**Known remainder.** An anonymous-position built-in is routed correctly but does not compile yet: `resolve_bodies.specializeCallSites` pairs AST instances to IR components positionally over `ast_file.components`, never visiting the anonymous components the resolver appends afterwards, so the parametric built-in falls back to its stub module and validation reports `E012` on `a`, `b`, and `out`. `tests/fixtures/circuits/builtin_xor_anonymous.circ` pins the route (no `E001`) and nothing more; closing the gap renumbers specialization ids and is a separate initiative.

### The JavaScript budget is per page and gzip is the gate

**Decision.** `bun run bundle` (`site/scripts/check-bundle.ts`, run after `bun --bun run build`) walks every `dist/**/*.html`, seeds the page's eager module graph from its `<script type="module" src>` and `<link rel="modulepreload" href>` tags, follows the built chunks' static imports transitively, and sums raw and gzip bytes — gzip per file (each chunk is its own HTTP response), never over a concatenation. Ceilings live in the committed `site/bundle-budget.json`: `default` `{ gzip: 10240 }` for every route, `routes["/playground"]` `{ raw: 368640, gzip: 122880 }`; `baseline` records the measurement at the time the file was written and never gates. Chunks reachable only through `import()` and inline `<script>` bytes are reported, not gated. The script exits 1 over budget, and also when `/playground` reaches no chunk beyond its seeds — a walker that follows nothing would pass vacuously. A build-free companion test, `site/test/bundle-graph.test.ts`, asserts that nothing reachable from `Base.astro`, `Nav.astro`, or `Footer.astro` imports `@codemirror/*`, `@lezer/*`, or `codemirror`. A ceiling is never raised silently: any raise is argued in the PR that raises it, with the measured number, and lands as a `routes` override, never by moving `default`.

**Rationale.** Phase 1 puts CodeMirror on the playground; the pages that do not need it (`/`, `/reference/*`, `/download`) must not pay for it, and "must not" needs a red gate rather than a review habit. Astro emits no `modulepreload` tags for a static build, so the chunk scanner is the only way past each page's entry script, which is why non-vacuity is an exit-1 condition and why the scanner is written for esbuild-minified syntax (`import{a as b}from"./x.js"`).

**Alternatives.** Vite's build manifest or `rollup-plugin-visualizer` (a dependency and a different number, not what the page loads); gating a single total across the site (hides a leak into a light page behind the playground's own weight); gating raw bytes (gzip is what the network transfers).

### The editor is CodeMirror 6 with a hand-written StreamLanguage

**Decision.** `/playground`'s `<textarea>` becomes a CodeMirror 6 editor built from six hand-picked, **exact-pinned** packages — `@codemirror/state 6.7.4`, `@codemirror/view 6.43.11`, `@codemirror/language 6.12.4`, `@codemirror/commands 6.11.0`, `@codemirror/lint 6.9.7`, `@lezer/highlight 1.2.3` — never the `codemirror` meta-package, and never `@codemirror/autocomplete` or `@codemirror/search`. `@lezer/highlight` is a direct dependency, not a transitive one: `tags` is imported by name when the `HighlightStyle` is built. The circ mode is a `StreamLanguage` over a hand-written tokenizer, not a Lezer grammar. `site/test/codemirror-pin.test.ts` is the gate: every version is a bare `x.y.z` in `site/package.json` and resolves at that same version in `site/bun.lock`, and none of the three forbidden packages is a dependency. The whole editor lives in one module, `site/src/scripts/circ-editor.ts`, which nothing imports statically. The keymap is hand-rolled from individual commands (`indentMore`/`indentLess` on Tab, `toggleComment` on `Mod-/`, `toggleTabFocusMode` on `Ctrl-m` / `Shift-Alt-m`, `undo`/`redo`) instead of `defaultKeymap` + `historyKeymap`; `history()` is kept, because per-file undo is a `StateField`.

**Rationale.** The meta-package pulls autocomplete, search, and lint in unconditionally, and none of the three is in this initiative's scope; pinning exactly is what makes a phase plan whose every CodeMirror name was read out of a specific `.d.ts` still true after the next `bun install`. A Lezer grammar would need `@lezer/generator` as a build step and a generated file to keep in sync with `circ-lang.mjs`; circ's token set is a dozen regexes. The keymap split is the pre-agreed 20 % rule firing: with `defaultKeymap` the chunk measured 98,646 bytes gzip against a 122,880-byte ceiling (80.3 %, inside the band), and importing `defaultKeymap` retains nearly every command in the package. Hand-rolling it costs 4,276 gzip bytes less and no accessibility: Backspace, Delete, and Enter still work unbound (the view translates them from `beforeinput`), and `Ctrl-m` is bound exactly as `defaultKeymap` binds it, so Tab is never a keyboard trap.

**Alternatives.** Monaco (a megabyte, a worker of its own, and a DOM framework); a React wrapper (no framework on this site); the `codemirror` meta-package (three unwanted packages); caret ranges (a minor bump silently invalidates the verified API surface); dropping `@codemirror/commands` entirely (its `historyField` *is* the per-file undo Phase 2 is built on).

### The editor chunk loads on idle, not on interaction

**Decision.** `site/src/scripts/circ-editor.ts` is reached only through a dynamic `import()`, fired from `requestIdleCallback` (falling back to `setTimeout(…, 0)`) after `/playground` paints — not from a first click or focus. Until it resolves the server-rendered `<textarea>` is the live editing surface and `state.source` tracks it; on resolve the editor is handed `state.source`, the textarea is removed, and the mount is unhidden; on reject the status line reads `Rich editor unavailable; using the plain text box.` and the textarea stays. This is a **recorded exception** to the playground plan prompt's "nothing heavy loads before interaction" (archived at `DOCS/archive/plan-playground.md`; full text at `git show ead16a942f6fec53becd9679b01f6e09fa2f0801:DOCS/PLANS_PROMPT.md`), and it does not extend to `libcirc.wasm`: `ensureReady()` keeps its first-interaction gate, now on the editor host's `focusin`. Measured on the slice that shipped it: the chunk is 289,367 bytes raw / 94,370 gzip, and it never enters a page's eager module graph — `/playground`'s gated numbers stayed at 11,857 raw / 5,052 gzip, and `bun run bundle` reports the chunk as an ungated informational line. No budget row is added for it.

**Rationale.** On `/playground` the editor *is* the page. A first-focus gate would show a bare textarea to every visitor who reads before typing, which is the one thing the editor exists to remove, and the chunk is the only heavy thing here whose absence a reader cannot see. Idle time is free by construction, and the textarea fallback means a failed or blocked chunk costs the visitor nothing but colour. The exception is bounded to this page: Phase 7's `<LiveEditor>` in the docs inherits none of it and gates its own activation.

**Alternatives.** Eager import (puts ~92 KB gzip in the page's gated graph for a reader who may never type); first-focus (the regression above); an idle *preload* plus first-focus mount (two mechanisms for one chunk, and the mount still costs a frame at the worst moment); gating the chunk in `bundle-budget.json` (the budget is keyed by route and gates eager graphs only — a lazy row is reported, never gated).

### One token table, two consumers

**Decision.** `site/src/utils/circ-tokens.mjs` is the single source of circ's token vocabulary: `DECLARATION_KEYWORDS`, `BUILTIN_TYPES`, `OPERATORS`, the `alternation()` that turns a word list into `\b(a|b|c)\b`, and the pure tokenizer `nextToken(line, pos, state)` / `tokenizeLine(line, state)`. `site/src/utils/circ-lang.mjs` builds its `keyword` and `type` `match` strings from `KEYWORD_MATCH` / `BUILTIN_MATCH` instead of carrying hand-written literals, and `site/src/scripts/circ-editor.ts`'s `circStreamParser` calls `nextToken` once per token; nothing else about the grammar object changes, so `astro.config.mjs` and `CodePreview.astro` keep working unchanged. **This is the bug fix:** the hand-written builtin list was `\b(and|not|wire|led|or|nand|nor|xor|xnor|bus)\b` — `rom` and `ram` were missing, so every memory in every docs code block on the site rendered unhighlighted. The three operator scopes deliberately stay three hand-written TextMate literals (`connection`, and the two `operator` patterns): they carry three different scope names and three different regex escapings, so collapsing them into one alternation would be wrong. `site/test/circ-tokens.test.ts` pins the two grammars against each other instead — each entry of `OPERATORS` is matched by exactly one of the three patterns and each pattern by exactly one operator, so an operator cannot be added to one grammar and missed by the other. `input_pin` / `output_pin` are **not** in `BUILTIN_TYPES`, and `circ-tokens.mjs`'s header records why. The file stays `.mjs` because `astro.config.mjs` reaches it through `circ-lang.mjs`, and it is the first `.mjs` under `site/src/utils/` to carry JSDoc types.

**Rationale.** Two grammars for one language drift, and this one already had: the same twelve primitives the compiler accepts were spelled ten times in one file and nowhere else, and nothing could have caught it. A shared table makes the drift impossible for the vocabulary and a test the only remaining risk for the shapes. Keeping the tokenizer pure and CodeMirror-free is what lets `bun test` prove the property that matters in the browser — `nextToken` always advances, which is the precondition `@codemirror/language`'s `readToken` enforces by throwing "Stream parser failed to advance stream." — in a phase whose manual checklist is recorded unrun.

**Alternatives.** Generating `circ.tmLanguage.json` from the table (the vendored copy lives in another repository, `https://github.com/jeffersonmourak/circ-lsp`, which this repo cannot edit — the header comment now points there instead of at a `tools/circ-lsp/` path that never existed in this tree); a Lezer grammar (a build step and a generated file to keep in sync, for a dozen regexes); driving the editor off the TextMate grammar itself (a regex engine and a scope→tag mapper in the page, to reuse eleven patterns); one alternation for all three operator scopes (loses the scopes).

### The editor palette is derived from the shiki themes

**Decision.** `site/src/utils/circ-editor-theme.ts` resolves the editor's token colours out of the same `shikiLight` / `shikiDark` objects the docs code blocks use (`site/src/utils/shiki-themes.mjs`), through an eleven-entry `TAG_SCOPES` table mapping each CodeMirror tag to one TextMate scope. `scopeStyle` takes the **last** `tokenColors` entry naming that scope or a dotted prefix of it, which is TextMate's own precedence and what makes `keyword.operator` resolve to the accent rather than to `keyword`'s green; a scope with no entry throws rather than falling back. Shiki's `settings.fontStyle` is split at derivation time — `bold` becomes `fontWeight`, `italic` becomes `fontStyle`, `underline` becomes `textDecoration`, and any other word throws. The chrome (background, foreground, gutters, caret, selection, active line) comes from the theme's own `colors` plus the site's CSS variables. `circ-editor.ts` holds one `Compartment` carrying `EditorView.theme(chrome, { dark })` and `syntaxHighlighting(HighlightStyle.define(specs))` together, and a theme flip reconfigures it in place; the view is never destroyed, so cursor, scroll, and undo history survive.

**Rationale.** A reader who sees `xor` green in a `/reference` code block and a different green in the playground editor learns that one of them is wrong. One derivation with a throwing lookup is what keeps them equal, and it fails loudly when `shiki-themes.mjs` moves. The `fontStyle` split is not cosmetic: `HighlightStyle.define` passes every non-`tag` key to style-mod as a CSS property, which kebab-cases it, so a pass-through would emit `font-style: bold` — invalid CSS that browsers drop in silence, on `keyword`, the most prominent token class in the file.

**Why a fourth module** where decision 15 named three. `createEditor` builds real DOM nodes unconditionally and `bun test` has no `document`, so the wiring in `circ-editor.ts` cannot be exercised headlessly. The palette derivation is exactly the behaviour that must not drift, and a pure module with no CodeMirror import is the only way a test can prove it does not; it also keeps `circ-editor.ts` a thin wiring file. `site/test/circ-editor-theme.test.ts` pins every colour, the prefix precedence, the totality of the palette over every tag the tokenizer emits across all 17 shipped sources, and the `fontStyle` split.

**Alternatives.** Hand-written CodeMirror colours (drift by construction); importing `@lezer/highlight` into the derivation and returning real `Tag` objects (couples the pure module to CodeMirror for nothing — `circ-editor.ts` resolves the tag names instead); re-theming by destroying and rebuilding the view (loses the cursor and the undo history on every toggle).

### Analyze offsets are mapped in a pure module

**Decision.** `site/src/scripts/circ-diagnostics.ts` owns every conversion between the compiler's coordinates and the editor's: 1-based **byte** columns become UTF-16 offsets through `byteColToUtf16`, and file-local line numbers become combined-document lines through `SplitFile.startLine`. `mapDiagnostics(doc, files, analysis)` returns one `MappedDiagnostic` per analyze diagnostic, in order, with a **nullable** span — a diagnostic blamed on a file with no editor buffer (`<builtin>/…`, or anything outside `/playground/`) keeps its row, carrying the raw path and the compiler's own file-local position, and `toLintDiagnostics` is the only place such rows are dropped. Spans clamp into `[0, doc.length]`, never invert, never split a surrogate pair, and widen by one code point when empty. The module imports no CodeMirror package, so `bun test` drives it against the committed `libcirc.wasm` with no browser.

**Both diagnostics producers go through it.** The playground has two: the analyze reply, and the status-1 compile reply, which carries its own `files[]` and must be mapped as itself rather than against the analyze result it replaces. Each one calls the same `publishDiagnostics(snapshot, analysis)`.

**The staleness guard.** `fire()` captures `const snapshot = state.source` before building the request and maps against that string. The existing `state.gen` check fires only once a *later* run has started, which cannot happen until the debounce elapses, so a reply can land after the reader has typed on. `@codemirror/lint` maps registered diagnostics forward through subsequent changes and has no way to know they were computed against an older document, so `editor.setDiagnostics` is **skipped entirely** when `snapshot !== state.source`; a fresher run is already scheduled. The list still renders, because it carries file-local positions, which do not go stale the same way.

**Rationale.** Both conversions are silently wrong when wrong: a byte-column mapper that assumes ASCII, or a mapper that forgets `startLine`, puts the squiggle on real text that is not the text the compiler meant. Neither throws, so only a test catches it — which is why the mapping is a pure module and not a closure inside the island.

**Measured, not assumed.** `@codemirror/lint` bakes its squiggle colours into SVG data URIs rather than CSS colour properties, so `circ-editor.ts` rebuilds `.cm-lintRange-error` / `-warning` with its own `underline(color)` instead of trying to recolour them; the lint *gutter* markers keep their defaults, since their colours sit in both a `fill` and a `stroke`. And the validator emits no per-identifier spans: `input b / not n(in=a) / output o(in=n.out)` reports `E004` over the whole declaration `not n(in=a)`, plus `W001` spanning exactly the unused `b`. The plan prompt's "a squiggle under exactly `a`" was wrong about both the code and the span, and the test pins what the compiler actually reports.

### The marker format does not fork; `joinFiles` is its inverse

**Decision.** The playground's interchange format stays one string with `// <name>.circ` line markers, read by `splitFiles`. `site/src/utils/split-files.ts` gains its exact inverse, `joinFiles(files)`, plus `isFileName(name)` — one predicate derived from the same `MARKER` regex, so the tab UI and the splitter cannot disagree about a legal name — and `joinConflicts(files)`, which names the four arrays the format or the request builder cannot represent: a blank non-last body, a marker line after content, an illegal name, and a duplicate name. `SplitFile` now extends a new `NamedFile { name, body }`, and `rootOf` / `requestFor` accept `readonly NamedFile[]`, so a tab array with no `startLine` drives the worker requests unchanged. Tabs, and later persistence and share links, are views over that one string; they add no second key and no second format.

**Round trip.** All 17 shipped sources join back byte-identically. Three normalisations are pinned by name rather than left to be discovered: a redundant leading `// main.circ` marker is dropped (but kept when dropping it would promote the next line to a marker), a source whose last line is a marker gains one trailing newline, and a non-canonical marker re-emits canonically because `MARKER` captures neither its inner nor its trailing whitespace.

**Rationale.** Examples, the tour, `compile-content.ts`, and the playground already speak this format; a tab model with its own representation would need a converter at every boundary and would drift from the content the site ships. Making the inverse total and its failures enumerable is what lets the UI warn instead of silently losing a file.

**Alternatives.** A JSON tab document (forks the format, breaks `compile-content.ts`); inferring the root from a field instead of position (decision 3 fixes the root as the last file, and reorder is how it changes).

### The last file is the root; reorder is how you change it

**Decision.** `rootOf(files)` remains `files[files.length - 1]`, and the tab strip marks that tab with a `root` badge. The model has no root field, and none is added: moving a tab past the end is the way to change which file is compiled. `requestFor` roots the request on the same entry, so the model, the badge, and the compiler always agree.

**Rationale.** One source of truth beats two that can disagree. A separate root pointer would need validation on every add, delete, and rename, and a stale pointer compiles the wrong file with no visible cause.

**Alternatives.** A `root` boolean on each tab (two things to keep in sync); a context-menu "set as root" (a hidden mode, invisible in the tab order, and still a second source of truth).

### One editor state per file is what makes undo per-file

**Decision.** The editor keeps one `EditorState` per open file and swaps the visible one with `setState`, rather than rewriting a single document on every tab switch. Undo history and selection are state fields, so per-file undo and a remembered cursor come for free; lint diagnostics ride a state field too, so a hidden file's squiggles are computed and stored while it is hidden and are already on screen the moment it is shown. The index bookkeeping — insert, remove, move, and where the active index lands after each — is a separate DOM-free module so a test can reach it, and the theme compartment fans out over every stored state on a flip, since a compartment reconfigure applies to one state only.

**Rationale.** With one shared document, `Ctrl-Z` after a tab switch rewrites the other file's text into this one. That is precisely the behaviour the plan defers rather than invites, and it is silent: nothing throws, the reader simply loses work. The cost of the alternative is bounded — one extension array shared by every state, each state holding only its own text and field values.

**Alternatives.** One document plus a saved-text map (loses undo and selection, and needs its own bookkeeping anyway); one editor view per file (multiplies DOM and defeats the point of a single mount).

### Diagnostics are mapped once per tab, and listed once overall

**Decision.** With files as tabs, each analyze reply is mapped once per tab against a synthetic single-file array, so the offsets are file-local and address that tab's own document. The mapper is total by contract — one entry per analyze diagnostic, every time — so every per-tab call returns the whole list. Each tab keeps only the rows it could place, and the placeless rows are emitted exactly once from a single extra pass. The staleness guard is re-based per tab: the whole push is skipped when the file count changed in flight, and per tab when that body has moved on since the request was sent.

**Rationale.** The obvious loop lists every unplaceable diagnostic once per tab, so a two-file project shows every builtin-blamed row twice and a five-file project five times. Making the flat list total-and-deduplicated is the only shape where the count in the panel equals the count the compiler reported, which is what a test can assert.

**Measured.** Across all 10 examples and all 7 tour steps, no diagnostic is ever blamed on a `<builtin>/…` path, so the list needs no filter today. That is kept as a regression case rather than assumed, because the compile route now resolves implicit builtins and those sources do appear in the analysis.

### The playground is an `app` layout variant of `Base.astro`

**Decision.** `Base.astro` takes `layout?: 'default' | 'app'` and stamps `data-layout="app"` on `<body>` for the app variant only, so every other page's markup is byte-identical to what it was before the prop existed. The app variant makes the body a `100dvh` grid of `auto 1fr auto` with `overflow: hidden`, strips `main`'s article padding and `max-width`, gives `main` its own `auto minmax(0, 1fr)` grid with `min-height: 0`, and compacts the footer without removing the row that carries the only theme toggle below 600px. Every rule in the block is scoped to the attribute, which a test enforces. Below 800px the lock is released, the panes stack, and the page scrolls again.

**Rationale.** A workbench and an article want opposite things from the same layout: one fills the viewport and scrolls inside its panes; the other centres a column and scrolls the page. A variant on the existing layout keeps one nav, one footer, and one theme pipeline, where a second layout file would fork all three. The `min-height: 0` is not decoration — a grid item defaults to `min-height: auto`, which lets the `1fr` row grow past the viewport, and with `overflow: hidden` on the body the bottom of the page then becomes unreachable with no scrollbar anywhere.

**Alternatives.** A separate `AppBase.astro` (forks the nav, footer, theme script, and head); making every page a grid (changes every page to serve one).

### The splitter is one custom property and a WAI-ARIA separator

**Decision.** The divider writes a single unitless CSS custom property holding the first pane's share of the space left over after the divider's own width, and exactly one grid rule reads it. It is a `role="separator"` element with `tabindex="0"`, live `aria-valuenow`/`min`/`max`/`text`, arrow and `Shift`-arrow stepping, `Home`/`End`, `Escape` to abandon a drag, and double-click to reset. Pointer capture keeps a drag on the separator even over the simulation canvas. A `ResizeObserver` re-clamps what is rendered but never commits, so the rendered ratio and the reader's *intent* are separate: a narrow window borrows the position rather than overwriting the preference.

**Rationale.** A percentage that ignored the divider's own width sums past 100%, and under the app layout's `overflow: hidden` body that clips invisibly instead of raising a scrollbar. Writing one property means a drag never re-lays-out the editor. The wrong-axis arrows deliberately return "not handled" so they keep scrolling the page, which is why the key helper returns a nullable number rather than a ratio.

**Alternatives.** Two width percentages (drift, and the divider's width has to come out of one of them); a library (a dependency for 200 lines); re-laying out on every frame (the editor re-measures on every drag frame).

### One localStorage key, one schema-versioned envelope

**Decision.** Everything the playground remembers lives under `circ.playground.v1` in a single envelope with a `version`, and every read runs through `normalize`, which drops unknown keys, clamps every number, and falls back key by key. A version mismatch or a parse failure resets to defaults with a note rather than migrating or guessing. Writes are debounced 500 ms and flushed on `pagehide` and on hide; the envelope is trimmed to a cap by evicting least-recently-updated projects before writing, a quota error evicts once more and retries exactly once, and a second failure disables persistence for the session while the page keeps working from memory. Storage is injected, so every one of those paths is driven by a test rather than hoped for.

**Rationale.** One key means a reset is one `removeItem` and a schema change is one version bump. Dropping unknown keys is what guarantees a hand-edited envelope can never smuggle a field into a compiler options object, where an unknown key is a bad request rather than a silent default. The quota and private-window paths are silent in a browser and cannot be triggered on demand, so they are the paths most worth proving.

**Alternatives.** A key per concern (a partial reset leaves an inconsistent set); no version (a shape change becomes a crash for every returning reader); copying langlang's `JSON.stringify(ws).includes("undefined")` corruption heuristic (it false-positives on any source containing the word).

### The status bar is a pure function of one input record

**Decision.** One `StatusInput` record goes in and one `{ kind, label, detail }` comes out, in a fixed precedence: a failure outranks everything, then the handshake, then work in flight, then diagnostics, then a good build. The island holds the record and calls one render. The label and the state dot are written only when the *kind* changes; the per-keystroke text lives in a non-live detail span, and a separate `role="status"` span is the only announcement channel, shared with the file-tab operations and the store's notes.

**Rationale.** Status text assembled inline at eight call sites cannot be reasoned about — the question is which state wins when several are true at once, and that is answerable only if the precedence lives in one place a test can drive. Keeping the live region quiet is the other half: a region that re-announces on every keystroke is worse than no region at all.

**Alternatives.** Writing `textContent` at each site (the shipped behaviour before this phase; no precedence, no test); one live region for everything (announces the artifact size on every build).

### Two debounces, a sequence counter per stage

**Decision.** Analysis runs on a 120 ms debounce and the build on a 350 ms one, each stage owning its own monotonic counter. The counter is claimed when the timer *fires*, never when it is scheduled, and `isCurrent` is re-checked after **every** await — including the follow-on preview or truth-table call, which re-uses the build stage's sequence. The build consults but never waits on the analysis: it skips the compile only when a *fresh* analysis already reported errors, so no ordering between the two timers can wedge the pipeline. While the source does not build, the last good preview, table, and canvas stay on screen dimmed; they are cleared only when the file NAME list changes, which is the one case where they describe a project that no longer exists.

**Rationale.** One debounce forces a single tradeoff between squiggle latency and rebuild churn; two let squiggles feel instant while the schematic stays still. Claiming at fire time is what keeps a call in flight valid while the reader keeps typing. The second-stage guard is the one the langlang playground omits, and its absence shows as a stale table arriving after a newer one. Dropping a reply is not cancellation — the worker has no abort, so a stale call finishes and its result is discarded on arrival; the truth-table pre-flight cap remains the only real defence against a long enumeration.

**Alternatives.** One debounce with one counter (the shipped behaviour before this phase); cancelling in the worker (the worker has no abort, and adding one means a session protocol); blanking the outputs on every failed build (the flicker this phase exists to remove).

### A share link carries the source in the fragment, under two keys

**Decision.** Sharing is a URL fragment and nothing else — no service, no network, no shortener. `#src=` carries deflate-raw plus base64url; `#src0=` carries plain base64url for a browser with no `CompressionStream`. Past 16,384 characters of payload the Share button refuses the link and copies the raw source instead, naming both the count and the limit. The codec is injected rather than reached for, so both paths are driven by tests even though both compression globals are absent under bun. Nothing in the codec throws: every malformed fragment — bad alphabet, bad deflate, invalid UTF-8, a share key with no codec to read it — comes back as a value, because a fragment is something a stranger can hand you.

**Rationale.** The fragment never leaves the browser, which is what lets the page keep its "nothing leaves the page" promise while still being shareable. Two keys rather than a version byte means the reader's browser picks the one it can read, and an old link keeps working when the codec changes. Measured over all 17 shipped sources, deflate is the shorter key every time and the largest lands at 390 characters, so nothing shipped comes close to the cap.

**Alternatives.** A version byte inside one key (a decoder must then parse before it can reject); a short-link service (network, storage, and an outage that breaks every link ever shared); base64 without the URL-safe alphabet (`+` and `/` need escaping in a fragment).

### A share link records the panels its sharer had open

**Decision.** Share writes a third key, `&ui=`, after the source and the kept images: a comma-separated list in plain text, as in `&ui=live,data,dec,clock,pin:clock,hz:200`. The tokens are the selected tab (`schematic`, `live` or `truth`), `data`, the Data panel's value base (`hex`, `bin` or `dec`, written only with `data`), `clock`, `drawer` for the console and memory drawer, `pin:<name>` and `hz:<number>` for the Clock panel's pin and frequency. The value counts toward the 16,384 cap with the source and the images. Share omits the key when nothing is open on the Live tab, so that link is the link it always was, and a link without the key opens as it always has. Opening a link applies each token as a click on its button would, and saves what a click saves. A token only opens: no link closes a panel, and no link starts the clock. A token that is unknown or malformed, a pin the circuit lacks, and a frequency outside the Clock panel's range are each dropped alone, without a message. The agent's `circ_create_share_link` writes the same key.

**Rationale.** A circuit that needs the Data panel to be read, as the SAP-1 does, was shared without it, and a visitor had to find the button. The sharer knows which panels the circuit needs, so the link carries the sharer's choice and the page opens nothing by default. Plain text keeps the key readable and editable by hand, and costs 36 characters for the example above. Zoom and pan stay out: they depend on the visitor's window. The value base is the visitor's own setting, and a link changes it as a click on the panel's own button would: a count is read in decimal, and the sharer knows that.

**Alternatives.** Opening the Data panel on every shared link (a default the sharer did not choose); packing the state into the deflated source payload (an old page could no longer read a new link's source); applying the panels for one visit without saving them (a reload, which no longer has the fragment, would close them again).

### A share link's engine holds for its own project and is not saved

**Decision.** The `ui` key takes one more token, `compiled`, written when the sharer's session ran on the compiled engine. The event engine is every reader's default, so Share writes nothing for it; `event` is read if a link carries it. Unlike every other token, the engine is not saved as a click would save it. The page keeps it in memory beside the id of the project the link opened: that project's session runs on the link's engine, every other project runs on the reader's stored engine, and a reload returns to the stored one. The settings show the engine in use with a note that a link chose it, and choosing an engine there ends the link's choice. An engine name the page does not know is ignored.

**Rationale.** A circuit shared to be watched at speed, as the SAP-1 is, needs the faster engine, and the sharer knows that. The engine is unlike a panel, though: it decides what every circuit the reader opens computes between settled states, and whether a fault stops a session. A link from a stranger must not change that for the reader's own work. The frequency a link may carry rises to the compiled engine's maximum, and the panel clamps it to the engine in use.

**Alternatives.** Saving the engine as the other tokens are saved (one link would silently move all of a reader's projects to the compiled engine); storing the choice with the project (a new stored field, and still a setting the reader did not choose, kept across visits); writing `event` in every link (every link grows, and a link that needs no panel state stops being the link it always was).

### The Clock panel's maximum is the engine's

**Decision.** The panel offers 0.1 Hz to 10 kHz on the event engine and to 100 kHz on the compiled engine. The field, the slider and the pacer all take the maximum of the engine in use, and a setting above the event engine's comes down when a session returns to it.

**Rationale.** The compiled engine settles a SAP-1 cycle in a tenth of the time. Measured in Chrome 159 with the canvas and the Data panel open, the SAP-1 count program holds 10, 20 and 30 kHz at 120 frames a second and tops out near 41 kHz at about 82, where the 8 ms the clock may spend in each frame are used up. A smaller circuit goes higher, which is why the maximum sits above what the SAP-1 reaches; the panel already says when a clock runs behind its setting. The event engine reaches about 3.9 kHz on the same program, so its 10 kHz maximum stands.

### The fragment is scrubbed at parse time, before anything can read it

**Decision.** A classic inline script at the top of the playground markup stashes the fragment on a global and immediately calls `history.replaceState` to remove it, inside `try/catch`. The island reads the stashed copy. It then walks load precedence one rule at a time — a share fragment, a `#pick=` id, the project last open, the first catalogue entry — with each failure falling through to the *next* rule and posting a note, never skipping to the default.

**Rationale.** The page promises in its own prose that nothing leaves it, and analytics is mounted on every page. A classic inline script runs during parsing while a hoisted module script is deferred until after it, so the fragment is gone from `location.href` before any analytics init can read it — a structural guarantee rather than a configuration one. Scrubbing also keeps a reader's source out of the address bar and out of their own browser history. The one-rule-at-a-time fall-through is why the hash intent keeps every key it found instead of resolving to one: a share link that fails to decode should still open the `#pick=` beside it.

**Alternatives.** Configuring the analytics client to sanitise properties (depends on a key name in a snippet loaded at runtime from a CDN, and fails open); scrubbing in the island (too late — the island is a deferred module); not scrubbing (the source lives in the address bar and in history).

### Scratch projects are flat, capped three ways, and never hold shipped text

**Decision.** The workspace is three flat groups — Examples, Tour, and Yours — with no folders and no nesting. An example or tour step is stored **by id**; only the reader's own projects are stored by value, under Phase 3's three limits: at most 16 projects, 32 KB per source, 256 KB per envelope. Eviction is least-recently-updated and never touches the project the reader is typing into. A source over the per-source cap is omitted **whole** from what is written, stays in memory so the reader keeps typing, and is reported.

**Rationale.** Storing a copy of an example means a reader who returns after the example changes sees the old one forever, with no way to tell. Storing ids means the shipped content is always the shipped content. The `keep` id is the difference between an eviction that frees space and one that deletes the thing you were working on. Omitting an over-size project whole, rather than writing a record with a missing source, matters because the next read silently drops a record with a missing source and gives no note at all.

**Alternatives.** Folders (langlang's tree walkers were deliberately not ported — three fixed groups is the whole model); truncating an over-size source (loses work silently); no cap (one runaway project evicts every other one).

### The first edit forks a shipped example into your own project

**Decision.** Editing an example or a tour step does not overwrite it. The first change event creates a scratch project named after the shipped title, numbering it when the name is taken, moves the active id to the fork, and says so in the status line. Every later edit updates that fork in place. A shared circuit arriving by link is likewise created as a project of the reader's own, named by the site's own name generator, so editing it needs no second fork.

**Rationale.** A reader who opens an example, types one character, and comes back tomorrow should find both their edit and the pristine example. Forking on the first change rather than on a diff means the rule is one the reader can predict: touch it and it is yours. The consequence — editing back to the original text leaves you forked — is accepted, because a diff-based rule would silently discard a project the reader believes they have.

**Alternatives.** Overwriting the example in place (loses the shipped text for that reader forever); prompting before forking (a dialogue in front of the first keystroke); forking only on a real diff (unpredictable, and it deletes projects).

### The renderer exposes three host hooks, and the highlight reuses `hovered`

**Decision.** `circ-renderer` gains exactly three additions on its host-pin branch: `RenderOptions.onHover(id | null)`, firing only on a change; `CircCanvas.setHighlight(id | null)`, feeding the **existing** `SkinContext.hovered` flag through a private `highlightId` kept apart from the canvas's own `hoverId`; and `CircCanvas.getLayout()`, the public read accessor. The callback emits a bare id rather than a placed component, because a component object would have to be re-resolved against the layout anyway to reach a collapsed macro's synthetic id, and the accessor is what a name-to-box join needs regardless. The site pins the resulting sha and asserts, in a test, that the installed package's version matches the constant the site records and that both hooks exist on the prototype.

**Rationale.** Reusing `hovered` rather than adding a `highlighted` field means a skin needs one branch, not two, and the package's own skins stay untouched. Keeping the two ids apart is what lets a host highlight survive the pointer leaving the canvas — with one id, moving the mouse away would silently clear an editor-driven highlight. Seven headless tests in the renderer prove all of it with a stub element and no jsdom, including the collapsed-macro case that a topology-only lookup gets wrong.

**Alternatives.** A `highlighted` field on the skin context (two branches in every skin, forever); returning a `PlacedComponent` from the callback (allocates on every pointer move and still cannot answer the macro case); exposing the layout as a getter on the returned view object rather than the canvas (the canvas is what owns the grid it drew).

### Source and picture are joined by declared name, never by span

**Decision.** The link between the editor and the canvas is a join on `(name, kind)` between the root file's analyze symbols and the layout's top-level boxes. Only the root file takes part, and only boxes whose `origin` is empty: a sibling file's declarations and a macro's internals are asserted **excluded** rather than resolved, because the canvas draws one collapsed box per macro instance and never draws what is inside it. A `SourceLink` carries no range — the last good canvas stays on screen across an unbounded run of failing edits while the analysis behind it keeps refreshing, so a snapshotted range would come to point at whatever text had since moved into those columns. Ranges are read from the current declarations at the moment they are used.

**Rationale.** A compiled artifact carries no source positions, so a name is the only thing both sides have. Keeping the table and the declarations as two separately refreshed things is what lets the picture stay useful while the source is temporarily broken, which is the state a reader is in most often.

**Alternatives.** Embedding spans in the topology (a format change for a tooling convenience, and it would still be stale on the dimmed canvas); joining on position within the layout (meaningless — layout order is not source order); resolving into macros by turning on expand mode (a behaviour change that also requires relaxing the top-level filter, and it belongs to whichever initiative wants it).

### Settings are the envelope's sixth field, and the option names are the wire's

**Decision.** Every reader-facing compiler option lives in `settings`, one field of the existing envelope — no new key, no version bump. The stored names are camelCase and the wire names are snake_case, and one module translates between them: `optionsFor(op, settings, preloads?)` returns only the keys the library documents for that operation, so analyze gets nothing, compile gets one key, preview gets the two expansions plus a pinned `color: 'never'`, and the truth table gets its four plus preloads when there are any. The store owns clamping and fall-back; the projection re-validates nothing and defines no second normaliser.

**Rationale.** An unknown or mistyped option key is a bad request, not a silent default, so a whole build fails on a typo. Keeping the two vocabularies apart is what makes it impossible to spread a stored envelope into a request, and projecting per operation means a key that means nothing to an operation is never sent — which matters because sending it is indistinguishable from sending a typo.

**Alternatives.** Storing snake_case directly and spreading it (one stray key away from a failed build); one option object for every operation (sends keys the operation does not accept); validating in both the store and the projection (two rules that can disagree).

### One field is the truth-table cap, read by the pre-flight and by the request

**Decision.** `settings.truthTableCap` is the only cap. The page's pre-flight refusal reads it through `capRefusal(bits, settings)`, and the request carries it as `truth_table_cap` through `optionsFor`, and a test asserts that raising it moves both. The reader can raise it to the library's own maximum of 24; the page default stays 12, which is why the option is always sent explicitly rather than left to the library's default of 16.

**Rationale.** These were two constants in two places, and the plan named their drift as a live risk: raising one alone produces a silent refusal with no table. The pre-flight is not decoration — an enumeration cannot be stopped once started, because the worker has no abort, so refusing before the request is the only real defence.

**Alternatives.** Deriving the pre-flight from the request options (the same thing, later, and harder to test); no pre-flight at all (a 2^24-row enumeration with no way back).

### ROM images are session state, and the page refuses what the library would

**Decision.** A ROM image is held in the island for the life of the page and is never written to the envelope or to a share link. The page parses tolerantly — whitespace, commas, `0x`, comments — and validates strictly, checking the same three things the compiler checks in the same order, so an image the page accepts is one the library accepts. Images reach the truth table as `preloads` and the canvas through `getMemInfo` → `memBuffer` → re-view → `memLoad`, with the id checked against the analysis's declared shape before anything is written. A `ram` gets no box at all, only a sentence saying the circuit writes it.

**Rationale.** A full image at the largest legal shape is over a megabyte once hex-encoded, against a 256 KB envelope ceiling and an 8 KB share cap: persisting one would evict every project the reader has. Validating in the same order as the compiler means the page's message is the one the library would have given, before a request is spent. Checking the shape before writing matters because the alternative is loading bytes into whichever memory happens to hold that id.

**Alternatives.** Persisting images (evicts real work to store a file the reader still has); trusting the library's refusal alone (a round trip and a less specific message); a generic memory editor (a `ram` is written by the circuit, and offering to poke it invites a reader to fight the simulation).

### A live editor ships inert and shares one worker

**Decision.** A `<LiveEditor>` in the docs renders as an ordinary code block with a working expand link and nothing loaded. The editor, the compiler, and the diagnostics arrive on the first `pointerdown` or `focusin`, not on sight and not on load. Every instance on a page shares one compiler client, and the editor package is reached only through a dynamic import, so it never enters any page's eager module graph. Each instance runs its own two debounced stages at the same intervals the playground uses, guarded at every await, and keeps its last good schematic dimmed rather than blanking it while the source is broken.

**Rationale.** A tour page is something people read; most readers will never type into a snippet, and they should not pay for the possibility. Touch-activation rather than visibility means scrolling past costs nothing at all. One shared worker matters more than it sounds: seven snippets each spawning a worker would mean seven copies of the compiler resident on a page whose point is prose. Measured, a tour page with seven editors costs 5.6 KB gzipped — under the 10 KB default every other page holds to, so no budget row was needed.

**Alternatives.** Activating on an intersection observer (loads for readers who never type); one client per editor (seven compiler instances); a static import of the editor (puts a 100 KB chunk in front of a page of prose).

### An expand link carries a reference when it can, and a source when it must

**Decision.** The expand link on a live editor points at `#pick=<id>` while the snippet is unedited, and at the encoded source once it has been changed. When an edit is too long to carry, the link falls back to the id **and says so in its title**, because a reader who follows it would otherwise find their work silently gone. With no id to fall back to, the link refuses rather than pretending. The unedited path never calls the encoder at all.

**Rationale.** An unedited snippet is shipped content, and pointing at it by name keeps the URL short and makes the playground open the content rather than a copy that will go stale. The degrade case is the one worth being careful about: dropping an edit is defensible, dropping it silently is not.

**Alternatives.** Always encoding the source (long URLs for text the site already ships, and a copy that never tracks a content edit); always using the id (throws away the reader's edit with no warning at all).


### One simulation session, and every face drives through it

**Decision.** `site/src/scripts/sim-session.ts` owns the `CircRuntime` built from the compiled artifact. It holds the root pins and memories by name in declaration order (`origin.length === 0`, inputs then outputs — the collection `lib/engine_session.zig` makes for `--sim`), refuses what `--sim` refuses before touching the runtime (`E_NOPIN`, `E_NOTIN`, `E_WIDTH`, `E_NOMEM`, `E_ADDR`, as values with the protocol's argument), settles after every drive, applies the Memory panel's images as preloads at build and at `reset`, and notifies listeners (`drive`, `memory`, `rebuilt`, `destroyed`). The Simulate canvas is `new CircCanvas(session.runtime, …)` over it and reports its clicks back through `notifyExternal`; the Memory panel reads `session.runtime`; the Data tab drives `session.set`. The island keeps one session per artifact, built on first need, dropped on a new or absent artifact, with the reader's pins replayed by name onto the next.

**Rationale.** `renderCircuit` created the runtime inside the canvas, so nothing else could drive the circuit and the memory dock reached the runtime through the picture. A session that outlives the canvas is what a values view and a console need, and what lets a `reset` be the protocol's — a fresh runtime — while the canvas is rebuilt over it.

**Alternatives.** Driving the runtime from each face directly (three owners of one set of pin values); a renderer change to make `CircCanvas` accept a new runtime (a push and a pin bump for a rebuild the island can do).

### The session loads floating, and the page boots low on purpose

**Decision.** The session loads its runtime with `noInitialPinDrive: true`, so after `init()` every pin is unknown as it is under `--sim`. The page's boot — every root input driven low and settled once, which the renderer's `loadFromBytes` did for the canvas before — is `SessionInit.bootLow`, applied by the island at build and never by `reset`. A transcript test leaves it off.

**Rationale.** `--sim`'s RAM transcript depends on the first defined-high clock not being an edge; a runtime that had driven `clk` low first would write. After a console `reset` the page's session is exactly a fresh `--sim` process; before one, a first `set clk 1` on a freshly compiled circuit is an edge, because the page booted low, which is what the canvas always showed.

**Alternatives.** Booting floating everywhere (every pin `?` on a fresh compile, a visible change to a page whose readers click pins from `0`); driving low in `reset` too (the transcripts would not replay).

### The Data tab is rows over the session, spelled the site's way

**Decision.** `site/src/scripts/data-view.ts` is pure: `rowsFor(session, format)` gives one row per root pin with `formatPinValue` in the reader's base; `editRow` parses with `parsePinValue` and drives `session.set`, refusing a parse failure with the renderer's reason before touching the session; `toggleRow` cycles a one-bit input unknown → 1 → 0 → 1; `describeError` turns a protocol code into a sentence. A typed value is wholly known, as in the bus dialog — the renderer's parser takes no `x` bits — and a half-known value is written `10xx` with no prefix. The island renders a table, rebuilding on a shape change and updating in place otherwise so a field being typed into keeps its text; rows follow the session's events and the settings' base.

**Rationale.** The circuit's values are what an adder or an ALU is for, and the site already has one spelling for a value; a second parser here would be a second set of rules. Rendering in place is what lets the rows follow a canvas click while the reader is mid-edit.

**Alternatives.** A per-bit editor (the renderer's dialog does not have one either); a second value grammar for the tab (two spellings on one page).

### Errors are the protocol's, as values

**Decision.** A session method answers `{ ok: true, … }` or `{ ok: false, code, arg }`, with `code` one of the ten codes of `lib/sim/protocol.zig` and `arg` the text `--sim` prints after it (`data`, `data 0x10`, the compiler's image reason). `site/src/scripts/sim-executor.ts` spells such a value `err E_ADDR data 0x10`; `site/src/scripts/data-view.ts` spells it as a sentence. Neither face decides what is wrong; the session does, once, in the loop's order.

**Rationale.** The console must print what the CLI prints, and the Data tab must say the same thing in words. One set of reasons produced in one place keeps the two from drifting, and a value rather than a throw keeps a typo from becoming a stack trace.

**Alternatives.** Throwing typed errors from the session (every face wraps every call); the executor re-checking names and widths itself (two copies of the loop's rules).

### Files are the Memory tab's, and the console points at it

**Decision.** `load <mem> <path>` and `save <mem> <path>` go through an injected `FileSource { read(path); write(path, bytes) }`, with failures spelled as Zig's `@errorName` spells them (`FileNotFound`, `AccessDenied`, `FileTooBig`). The transcript test's source is the repository root, so the goldens' `err E_IO tests/fixtures/mem/does_not_exist.bin: FileNotFound` replays; a unit test's is `MemoryFileSource` over a map; the page's (Phase 3) refuses every read and write with one reason that names the Memory tab. Image bytes are checked by `validateImageBytes` in `lib/memimage.zig`'s order and refused with `writeImageError`'s wording — `17 words exceed capacity 16` — which is not the dock's `describeRomError` sentence.

**Rationale.** A browser has no cwd, and the page already has one place that reads an image file and shows what a memory holds. Keeping the reply protocol-shaped (`err E_IO <path>: <reason>`) means a script written for the CLI fails in the console the way it would fail on a machine without the file, and the reader learns where to go from the reason.

**Alternatives.** A drop box on the console (a second file surface beside the Memory tab); a virtual file system in the page (state the reader cannot see); the dock's sentences in `E_MEMFMT` (a transcript that does not match the CLI).

### The transcript test compiles its circuits in the test

**Decision.** `site/test/sim-transcripts.test.ts` reads the rows of `tests/sim/golden_test.zig`'s table by hand — script, circuit root, `--mem` preloads — compiles each root through the committed `libcirc.wasm` (`instantiateLibcirc`, `callOp('compile')`), loads the bytes into a real `CircRuntime` with `noInitialPinDrive`, builds a `SimSession` with the preload as a Memory-tab image, prints `handshake` then every reply from `execute`, and compares the joined text to `tests/fixtures/expected-sim/<name>.txt` byte for byte. It honours `SKIP_LIBCIRC_TEST=1` and never writes a golden.

**Rationale.** The goldens are the CLI's own proof, kept by `UPDATE_GOLDENS=1 zig build test`; a site test that reads them from the repository cannot drift from them, and one that compiles in the test proves the whole browser path — library, artifact, runtime, session, executor — not a vendored copy of its output.

**Alternatives.** Vendoring the four transcripts into `site/test` (a second copy to keep in step); asserting on a hand-written subset of replies (the handshake and the counted blocks are where the spelling goes wrong).

### The console's value spelling is the protocol's

**Decision.** `site/src/scripts/sim-protocol.ts`'s `parseValue` is `std.fmt.parseInt(u64, text, 0)` over `bigint`, the standard library's rules copied: a leading `+` or `-` (a negative literal overflows an unsigned type, except `-0`), a `0x`/`0o`/`0b` prefix only when more than two characters follow the sign, no underscore at either end of the digits and any number between them, digits checked against the base, at most sixty-four bits. `parseLine` copies `protocol.zig`'s per-verb checks in order, so a bad literal is reported before a later shape error exactly where the CLI reports it. Replies write `0x` lowercase hex with no padding, as `writeHex` does. The Data tab keeps the renderer's `parsePinValue`/`formatPinValue`.

**Rationale.** A console that accepted `1e3` or refused `+10` would answer a CLI script differently from the CLI, and the goldens are the test. The Data tab is a form on the site, so it spells values the way the canvas does; the console is the protocol, so it spells them the way the protocol does.

**Alternatives.** One parser for both (either the canvas accepts `0o17` and underscores, or the console loses them); approximating `parseInt` with a regular expression (the underscore and prefix rules are where an approximation differs).

### `reset` rebuilds the canvas, and a new artifact replays the pins

**Decision.** The protocol's `reset` builds a new runtime from the same bytes, leaves every pin undefined, re-applies the Memory tab's images and emits `rebuilt`; the island builds a fresh `CircCanvas` over the new runtime without replaying the reader's pins, the Data tab re-reads, the console prints `# reset` and the handshake. A new artifact builds a new session, and that one *does* replay the reader's pins by name, as the page always has. `quit` prints `ok bye` and is otherwise `reset`. The page boots each new session low (`SessionInit.bootLow`), never a reset one.

**Rationale.** A reader who typed `reset` asked for the protocol's state, which is every pin unknown; a reader who edited the source asked for the same circuit with the same pins. One gesture, two meanings, and the session tells them apart by which method ran. There is no process for `quit` to end, and the nearest true thing is the state a fresh process would have.

**Alternatives.** Replaying the pins after `reset` too (the transcripts would not replay); ending the session on `quit` (a dead prompt with nothing to bring it back).

### The handshake prints when the session is built

**Decision.** `handshake(session, fileName)` prints `ready proto=1 pins=<N> warnings=<W>`, a `pin` line per root pin and a `diag warning` line per warning from the current analysis, with the root file's name as the CLI's argument, the moment `ensureSession` has a session, before the reader's pins are replayed. `pins` re-prints the pin table on demand. A session with errors never exists, so `error diags=…` is never printed.

**Rationale.** A reader who opens the console expects to see what `--sim` shows first, and the pin table is what they need to type a `set`. Printing it at build rather than at the first prompt keeps the log in the CLI's order.

**Alternatives.** Printing the handshake on the drawer's first open (a log that starts mid-session); the diagnostic's own file name per line (not what the CLI prints).

### The drawer is one element under two tabs, with two tabs of its own

**Decision.** One `.pg-drawer` under the output panels, hidden unless the output tab is Simulate or Data, holds a strip — Console and Memory — over one body; its height is a second `createSplitter`, horizontal, whose ratio persists as `layout.ratios.drawer`; it collapses to its strip with the dock's gesture. Which tab is selected and whether it is open are island fields. The Console keeps one transcript and one history whichever output tab is open, because it drives one session.

**Rationale.** The console and the memory panel are faces on the session, and the session is one; two drawers would be two logs of one conversation. Under Preview and Truth table there is nothing to drive, so the drawer leaves with them.

**Alternatives.** A console per output tab (two histories for one session); a drawer on every tab (a dead prompt under a truth table); persisting the drawer's tab (a reload that lands on a memory tab for a circuit without one).

### The Memory panel reads the session and lives in the drawer

**Decision.** The memory panel moved from the editor's dock to the drawer's Memory tab, shown while the circuit declares a rom or a ram, as its dock tab was; `DockTab` is `'diagnostics' | 'settings'` and a stored `memory` falls back. The panel's grid, hex box, file load and clear are unchanged; it gains a `Save image` button that downloads `<mem>.bin` from `session.storeImage`, enabled while the circuit runs. `memVisible` reads the drawer, so a session event redraws the grid only while it is on screen.

**Rationale.** A memory's contents are runtime state, not source, so the panel belongs beside the console that drives the runtime, not beside the diagnostics that read the text. Moving it is what lets `load` and `save` point at one place.

**Alternatives.** A file surface on the console (a second way to load an image); leaving the panel in the dock and linking to it (a pointer across the page).

### A session lives as long as its artifact

**Decision.** The island keeps one `SimSession` per compiled artifact: built lazily the first time Simulate or Data is opened with one, dropped (runtime destroyed, canvas destroyed, console told `# session ended`) the moment the artifact hook delivers different bytes or none. The Simulate canvas is built over the session on demand and destroyed without destroying the runtime; the Data tab, the Memory panel and the console never hold a runtime of their own.

**Rationale.** The artifact is the circuit; a session over stale bytes would answer for a circuit the reader no longer has. Building on first need keeps the Preview and Truth table tabs free of a runtime they never read.

**Alternatives.** A session per face (three runtimes for one circuit); building the session at every compile (a runtime for readers who never open Simulate).

### Documentation lands with the code

**Decision.** Each phase's last slice writes what it changed: the console's browser section in `DOCS/sim-protocol.md` landed with the console, and every locked decision a phase exercised was appended here at that phase's close — decisions 1, 3, 8 and 9 for Phase 0, 7 for Phase 1, 2, 4, 10 and 11 for Phase 2, 3, 5, 6 and 8 for Phase 3, 9 and this one for Phase 4. The archive is produced per `DOCS/prompts/ARCHIVE.md` only when the human asks.

**Rationale.** A document written after the fact records what someone remembers; one written with the slice records what the slice did, and the reviewer reads both in one diff.

**Alternatives.** One documentation phase at the end (the phase every plan cuts first).

### Session events carry what was driven

**Decision.** A `drive` event carries its `assigns` — each pin's name, value and the mask the runtime received — beside `names`; a `memory` event names its `op`: `poke` with the address, value and mask, `clear`, or `load` with the word count. `notifyExternal(assigns)` takes what the canvas drove. `applyPreloads({ silent })` reports a `load` or a `clear` per image it applied unless silent; the build and `reset` apply silently.

**Rationale.** A face that wants to say what happened must not reconstruct it from another face's state; the session knows, once, at the moment it drove. The build and `reset` are moments the handshake already records, so a comment there would be noise.

**Alternatives.** Faces re-reading pins after each event (a value read after the fact is not the value driven when a mask was partial); a tag on the session's API naming the caller (the console tells its own lines apart by being busy).

### `commandFor` is the one spelling

**Decision.** `console.ts`'s `commandFor(event, session)` turns a session event into the lines the console prints: one `> set <pin> <hex>` per assign with the mask only when the pin is not wholly known, `> poke`, `> clear`, each followed by the `ok` the session gave; an image applied from the Memory tab is a `#` comment naming the memory and the word count; a rebuild is `> reset`, `ok`. Values are canonical (`value & defined`), as the executor's are.

**Rationale.** The log is a transcript, and a transcript has one spelling. The browser refuses `load`, so an image claimed as a `load` line would be a line the CLI could not have printed; a comment is the honest record and a script ignores it.

**Alternatives.** Re-running the executor for a face's action (a second `set clk 1` is not a second edge but is a second settle, and `poke` twice is twice the work); logging in the Data tab's base (a transcript in three bases).

### A page line looks like a typed line

**Decision.** A line another face caused is byte-identical to the line typing it would have produced, and its span carries `data-origin="page"` for the stylesheet only. A console-typed line is not echoed twice: the listener skips events that arrive while the console is running a line. `> reset`, `ok` and the handshake are what every reset prints, whoever caused it.

**Rationale.** The promise is that the log can become a script; a marker inside the text would break it, and a marker outside the text costs nothing.

**Alternatives.** A prefix or a colour word in the text; a separate log for page actions.

### The Memory panel writes through the session

**Decision.** The panel's RAM cell write and clear call `session.poke` and `session.clear`; the session settles, tells the faces and logs the line. A ROM edit stays an image edit through `applyPreloads`, which is why it logs as a comment. `memHost()` stays the panel's read path.

**Rationale.** One owner of the runtime was the driver plan's first anchor, and the panel's two direct calls were a leftover of its move; a write around the session is a write the log cannot see.

**Alternatives.** Emitting events from the panel itself (a second source of truth for what was written).

### `Copy script` is the commands only

**Decision.** `console.ts`'s `scriptOf(lines)` keeps an echo without its `> ` and a `#` comment as it is, and drops every reply; the console's Copy script puts that on the clipboard, Copy log the whole transcript. Both go through `navigator.clipboard.writeText`, guarded; the status span says what went, or that the clipboard is unavailable.

**Rationale.** The CLI refuses an echo as written, so a log pasted whole is not a script; the button is the honest way to get one, and the document now says so.

**Alternatives.** Echoing without a mark (a `set a 1` line the reader could not tell from a reply that reads the same); a download instead of the clipboard (a file for a line the reader wants to paste).

### The toolbar is the console's own top edge

**Decision.** A `.pg-console-bar` above the log carries a title — `circ-compile <root>.circ --sim`, the command the terminal is running — and, at the right, Clear, Copy script and Copy log, styled as the dock's toggle. `Ctrl+L` stays.

**Rationale.** An editor's terminal names its shell and keeps its actions at the top edge of its own panel; a strip that took the log's width would push the text about.

**Alternatives.** The actions on the drawer's strip beside the tabs (they would apply to the Memory tab too); a floating button over the log (over the text it acts on).

### Autoscroll holds while the reader reads

**Decision.** The log follows a new line only when it was already at its end, within a line and a half; a submit and a handshake always scroll to the end. No jump-to-end affordance is built.

**Rationale.** A reader scrolled up is reading; a line the page appended for them must not take that away, and the next thing they type brings them back.

**Alternatives.** Always following (the terminal's default, and the reason terminals grew a scroll lock); never following (a prompt that answers off screen).

### The prompt is one line in the terminal

**Decision.** The input has no border and no background of its own; a `>` glyph in the accent colour precedes it on the same baseline; a click anywhere in the panel that is not a button, an input or a selection focuses it; `Escape` clears the line and resets the history cursor; the panel, not the input, shows the focus ring.

**Rationale.** A terminal has one caret and it is where the text goes; a field with its own box reads as a form.

**Alternatives.** A `$` prompt (the echo in the log is `> `, and one glyph is one story); a multi-line prompt (the protocol is line-oriented).

### Line kinds are the stylesheet's

**Decision.** `consoleKind` classifies a line by its first characters — `err`, `echo`, `note`, `reply` — and `data-ok` marks a reply that begins with `ok`; the stylesheet colours them: `ok` replies in `--term-ok`, errors in `--danger`, echoes in `--term-echo` with the mark in the accent colour, comments in `--muted`, page-originated lines at reduced opacity. The two tokens are defined in both themes beside the site's palette. No line gets an icon or a prefix beyond its text.

**Rationale.** Colour is what a terminal has to tell a reply from an error at a glance, and colour costs the text nothing.

**Alternatives.** ANSI sequences in the text (a log that is no longer the CLI's); a per-line icon (a prefix a copy would carry).

### The document says what a script can take

**Decision.** `DOCS/sim-protocol.md`'s browser section says the log records every face, that the CLI refuses an echo as written, that Copy script gives the lines `--sim` accepts, and that a copied `help` prints one `E_PROTO` and goes on.

**Rationale.** The section had claimed the echoes are ignored, and they are not; a reader who saved a log would have met an error the document said could not happen.

**Alternatives.** None: a false sentence in a reference is a defect.

### A new project is a new terminal

**Decision.** Opening another project clears the console's log and history and skips the `# session ended` line the dropped session would have printed; the next handshake is the first line. Edits within a project keep the log, ending the old session and opening the new one in place.

**Rationale.** A terminal under a different program is a different terminal; a log that carried one circuit's pins into another's would read as one session that never was. Within a project the reader is still working on the same circuit, and the log of their edits is worth keeping.

**Alternatives.** Clearing on every recompile (the history of a debugging session gone with each keystroke); keeping everything (the human's review found it read as one long session).

### A face is attached to a module file, beside the project

**Decision.** A chip face is stored in the playground envelope as `moduleFaces`, keyed by project and file with the key kept images use (`sourceImageKey`). Each entry holds the face name, an optional port map, options, and `off`. Nothing is written into the `.circ` source or the artifact. `site/src/utils/module-faces.ts` owns the shape and `site/src/scripts/chip-faces.ts` the section, the canvas hook and the agent operation. The three faces are the renderer's (`circ-renderer/faces`), chosen by name.

**Rationale.** A face is a way of looking at a module, not a fact about the circuit: the same file compiles to the same bytes with or without one. Keying by file makes every chip of a module agree and lets the face follow the file through duplicate, fork, rename and delete by the path kept images already take.

**Alternatives.** A pragma or comment in the source (the language would carry a rendering concern, and every tool would have to skip it); binding by instance (two chips of one module could disagree, and a face would be lost when an instance is renamed); a separate storage key (a second thing to migrate and trim).

**Known remainder.** A face on a nested module is not visible yet: the Live canvas collapses a module instantiated by the entry file and does not draw what is inside it. A screen backed by a memory and a face drawn by the reader's code are not built; the entry's `options` and the face name are open so that either can be added without a new shape.

### Face on and off is one switch per module

**Decision.** `off` belongs to the file's entry. The Show control in the Chip faces section and a double-click on any chip of the module both set it, and every chip of the module follows through `setFaceShown`. A face that is off stays attached on the canvas, hidden, so that a double-click brings it back.

**Rationale.** A double-click is not discoverable, so the section needs a control, and the two must be one switch or they will disagree. The renderer toggles one chip; the stored state is per file; the controller reconciles them after every layout.

**Alternatives.** Per-chip state (nowhere to store it that survives a recompile, since chip ids are layout ids); detaching on off (the double-click could not turn it back on).

### The face key of a share link is plain text

**Decision.** A Share link carries faces as `&face=<file>:<face>[,<token>…][;…]`, where a token is `<face port>~<module port>`, `<option>=<value>` or `off`. Files and tokens are sorted, file names are percent-encoded, and an option at its default is omitted. The text counts toward the 16,384-character cap. An empty text adds no key, so a link with no faces is byte-identical to the link made before faces existed. The decoder ignores an unknown face, file, port or option and never fails the link.

**Rationale.** The text is short enough that compression would lengthen it, and a reader can write it by hand. Sorting and omitting defaults make one project yield one link. Ignoring the unknown lets a link made by a later build open in an earlier one.

**Alternatives.** Folding faces into the compressed source payload (changes every existing link's bytes and hides the faces from a reader); JSON in the fragment (three times the characters after encoding); an error for an unknown face (a link would stop opening when a face is renamed).

### Content declares faces by file; a reader's choice overrides them

**Decision.** An example or tour step may carry `faces`, keyed by file name. The playground uses them as defaults for that project, and a fork copies them. A reader who removes a content face stores the entry `{ face: 'none' }`, which holds the default off. A docs live card receives its faces keyed by import name (`cardFaces`), since a card has no project.

**Rationale.** A shipped example must be able to show a display with no stored state, and the reader must still be able to take it off; without the marker the default would return on the next read.

**Alternatives.** Seeding the store on first open (a write on a read, and the content could never change the face afterwards).

### The site's chip skin draws the face inside a plain shell

**Decision.** `circ-skins.mjs` draws a chip that shows a face as its outline with no header band, instance name or port names, and hands the inner rectangle to the face.

**Rationale.** The renderer's default skin does this for its own chip; the site overrides that skin, so it must do the same or the header band is painted across the display.

**Alternatives.** Drawing the face under the header (the display is cut off and the box is no smaller).

### A face that cannot bind keeps the plain box, and its message stays under it

**Decision.** A chip whose face cannot bind is laid out as if it had no face. The site's skin asks the canvas for the ring alone (`drawProblem`, clipped to the box) and writes the reason itself on a plate beneath the box, wrapped to the box's width and capped at 56 screen pixels of height. After any face change that does not come from a double-click on a chip, the page fits the circuit again; a double-click keeps the reader's view unless they have not moved it.

**Rationale.** The canvas centres the reason on one line under the box. The grid has no margin beyond its last chip, so a narrow chip in the last column lost the end of its message off the canvas. The box is always on the grid, so a plate no wider than the box is too. A change made in the settings can resize a chip the reader is not looking at, and the old view was fitted to a grid that no longer exists.

**Alternatives.** Changing the canvas's own plate in circ-renderer (the right home, and a follow-up: it needs a renderer release and a pin bump); widening the chip to hold the message (the box would no longer be its plain size); refitting after a double-click too (the view would jump under the reader's pointer).

### The share link cap is 16,384 characters, and it is checked on arrival too

**Decision.** `SHARE_CAP` is 16,384, up from 8192. `decodeShare` refuses a fragment whose payload (source, images, panels and faces, the sum `encodeShare` counts) is longer than the cap, before decoding any of it, and refuses a source that unpacks to more than 32 KiB, the store's `MAX_SOURCE_BYTES`. Inflation stops one chunk past that bound; memory images stop at 4 MiB. Either refusal is `too-large`, and the page says so in the banner over the editor, as an alert that stays until dismissed, naming the size and the limit and what is open instead. Nothing about the format changes.

**Rationale.** Nothing recorded a reason for 8192, and the SAP-1 sat 190 characters under it. A fragment never reaches a server, so the limits that matter are the page's own: the store keeps 32 KiB of source per project, which is about 12,500 characters at the SAP-1's ratio, and `circ_create_share_link` returns the URL inside a 32 KiB tool result. 16,384 covers every project the store keeps and fits the result. The decoder had no bound at all: a short link could inflate without limit, and a source over the store's limit opened with only a line in the status bar. A reader who follows a link and sees another project must be told why.

**Alternatives.** 32,768 (the URL would not fit the agent result); bounding only the encoder (the unbounded inflate stays); following the lifted limits of the dev playground (the bound must stay finite, and a link should open the same everywhere); a status-line note alone (the reader sees a project they did not ask for and nothing that says why).

**Compatibility.** Every link the Share button has made is under the old cap, so every one still opens, byte for byte. A longer link made by this build also opens on a build that predates it, whose decoder has no cap.

