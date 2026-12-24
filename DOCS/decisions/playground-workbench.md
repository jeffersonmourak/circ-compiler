# playground-workbench

The entries below record the decisions of the playground-workbench initiative: `/playground` rearranged into one fixed frame with a rail, a Bench column and a tabbed bottom panel, and `/gallery` rebuilt as a grid of cards that expand in place. The design reference was a set of boards on a design canvas outside the repository; nothing from it is tracked. The plan is summarized in [the archive](../archive/plan-playground-workbench.md); the full prompt is preserved at `64e814bfb6e21b1c6020b12cc28ad4e642866c93` (`git show 64e814bfb6e21b1c6020b12cc28ad4e642866c93:DOCS/PLANS_PROMPT.md`).

### One frame: rail, side panel, source, stage, Bench

**Decision.** The frame's rows are `48px · minmax(0, 1fr) · var(--pg-term-h, 36px) · 24px` and the body's columns are `64px · auto · var(--pg-source-w, 480px) · 1px · minmax(0, 1fr) · 1px · var(--pg-bench-w, 288px)`: a rail, the side panel it opens, the editor, a splitter, the stage, a second splitter and the Bench. Every child names its `grid-column`. `site/test/app-layout.test.ts` holds both strings.

**Rationale.** The previous page floated the Data card and the Clock card over the canvas and kept settings, diagnostics and the project list in popovers and a footer drawer. A circuit with many pins hid the canvas behind its own controls. A column per job puts every control at a fixed address and leaves the stage clear.

**Alternatives.** Keeping the floating cards and adding docking (two layout systems to maintain); a single right column holding both the Bench and the Library (the Library is opened rarely and the Bench is used constantly).

### The Bench holds what drives or dresses the running circuit

**Decision.** `aside.pg-bench` has five sections in a fixed order, `BENCH_SECTIONS = ['pins', 'clock', 'memory', 'faces', 'engine']`, each a fold with a header, under a tab row that scrolls to a section and lights the one in view (`activeSection` in `site/src/scripts/bench.ts`). Memory is hidden unless the circuit declares a `rom` or `ram`. The elements kept the class names the island already bound to (`.pg-data`, `.pg-clock-card`, `.pg-mem`), so the session code did not change. Chip faces moved here from Settings; the engine choice moved here from Settings.

**Rationale.** These five are the controls of one `SimSession`. Tabs that follow the scroll and sections that fold both answer the same problem, a pin list long enough to push Clock and Memory out of reach, and they compose: fold what is not needed, jump to what is.

**Alternatives.** Tabs that swap the panel (hides the pins while the clock is set); folds alone (no way to jump past forty pins).

### Bit cells up to eight bits, the value beside them

**Decision.** An input of one to eight bits shows one `1`/`0` cell per bit, most significant first (`DataRow.bits`, `BIT_CELL_MAX = 8`, `toggleBit`), and keeps its typed value field. A wider input shows the value field only. An output shows its value only. Below 800px an eight-bit pin's cells wrap to two rows of four.

**Rationale.** A cell shows the bit and toggles it in one target. Sixteen cells in a 288px column were too crowded to read, so the cut is eight. Outputs cannot be toggled, and cells there read as controls.

**Alternatives.** Switches (no value shown on the control); cells at every width with a "Bits" disclosure (more chrome for a case the value field already covers).

### The Bench is resizable and its width is stored

**Decision.** A second `createSplitter` sits between the stage and the Bench and writes `--pg-bench-w`. The width is `layout.benchWidth` in the envelope: 288 by default, 240 at least, 720 at most, and never so wide that the stage falls under 320px.

**Rationale.** Pin names and memory rows vary by circuit; a fixed width is wrong for most of them.

**Alternatives.** A fixed 288px column; a collapse button only.

### The envelope moves to version 3 by one migration

**Decision.** `STORE_VERSION = 3`. `migrateV2` deletes `dataPanel` and `footer`, sets `dataOpen: true`, and maps an open footer onto the new surfaces: Settings becomes `side: 'settings'`, diagnostics becomes `panel: 'problems'`. New fields (`bench.collapsed`, `panel`, `side`, `layout.benchWidth`) take defaults. `STORE_KEY` stays `circ.playground.v1`.

**Rationale.** A floating card's position and a footer drawer's state have no meaning in the new frame, so they cannot default; everything else can.

**Alternatives.** A new storage key (drops every reader's projects); keeping the dead fields (readers of the envelope would have to know they are dead).

### Console and Problems share the bottom panel

**Decision.** The terminal line is 36px collapsed and opens into one panel with two tabs, Console and Problems (`PANEL_TABS`). Diagnostics left the editor footer; the line keeps the error and warning counts as the opener for Problems. The panel stays under every view, including Schematic.

**Rationale.** Diagnostics and the simulator's log are both output about the current source, and a reader wants one of them at a time.

**Alternatives.** Problems in the side panel (takes width from the editor while reading errors about it); hiding the panel in Schematic as before (the counts vanish with it).

### The rail opens a push panel, and Library closes on a pick

**Decision.** The rail's three buttons open one `aside.pg-side` at a time (`SIDE_PANELS = ['library', 'agent', 'settings']`), which takes a column rather than covering the editor. Library is the old project switcher's tree with its search. Picking a project closes it; Agent and Settings stay open until dismissed. A delete asks in place: a box under the row with Delete and Keep, which stays until one is chosen.

**Rationale.** A push panel keeps the source visible while a setting changes. Library closes on a pick because the pick is the reason it was opened. The old two-press delete disarmed after four seconds and said so only in the status line.

**Alternatives.** Popovers (cover the editor); Library that stays open (kept as a possible setting, not built).

### Below 800px, one region at a time

**Decision.** Under `(max-width: 800px)` the frame shows one region, named by `.pg[data-mtab]` and chosen from five tabs in the status line's track: Code, Circuit, Bench, Console, Library. The rail becomes a sheet opened by a More button in the header. Targets are at least 44px.

**Rationale.** Three columns do not fit a phone, and a stacked page puts the canvas below a screen of source.

**Alternatives.** The previous stacked layout; a drawer per column (three gestures to learn).

### Gallery cards expand in place by dense grid placement

**Decision.** `/gallery` is a grid of cards, each followed in the markup by its expansion, which spans every column. `grid-auto-flow: row dense` drops the expansion to the next row and lets the following cards fill the row it left, so no script computes positions. One expansion is open at a time. The page's script hides, reveals and moves focus (`site/src/scripts/gallery.ts` holds the pure parts: `tagsOf`, `factsOf`, `matchesCard`, `neighbour`); everything a card shows is in the markup. `/gallery#<slug>` opens that card.

**Rationale.** A reader compares circuits in the grid and reads one in depth without losing their place. Markup order keeps the expansion next to its card for a keyboard and a screen reader.

**Alternatives.** A detail page per circuit (a navigation for six lines of source); a modal (covers the grid).

### A card's drawing is a live canvas, not a picture

**Decision.** Each card's thumbnail is a `LiveCanvas` in `thumbnail` mode, mounted when it nears the viewport and scaled to its box by CSS; the expanded card mounts a second, interactive one with `values="chips"`, one labelled value per root pin (`pinChips`). Nothing mounts until it is on screen.

**Rationale.** The previous gallery already mounted one canvas per card, so the cost is the same, and a drawing made by the renderer cannot fall behind the renderer the way a build-time picture would. `/gallery` ships 2.9 KB of gzipped script against a 10 KB ceiling.

**Alternatives.** Build-time pictures (a second drawing path and a stale-image risk); one shared canvas moved between cards (loses a card's toggled pins when another opens).

### The frame was matched to the boards control by control

**Decision.** After the first build, every region was compared with its board and redrawn where it differed. The controls are now one small set of classes in `global.css` (`.pg-btn`, `.pg-seg`, `.pg-field`, `.pg-select`, `.pg-check`, `.pg-chip`, `.pg-badge`) over two tokens the boards use and the site lacked, `--pg-ink` and `--pg-line`. The changes a reader of the code will notice:

- The views run Live, Schematic, Truth. The bottom panel sits under the editor and the stage only; the rail, an open side panel and the Bench run the full height beside it. The Bench can be hidden from its title and brought back from the stage's toolbar (`bench.hidden` in the store). The source is one of the rail's panels, on the wide layout only: Code, Library, Agent and Settings share the slot beside the stage, one at a time, and the Code item is always at the top of the rail (with a red mark while the source is away and has an error). A control at the end of the file strip closes it, and Ctrl+\\ or ⌘\\ toggles it (`side` in the store; `layout.sourceHidden` is kept in step so an older stored layout still reads). The source keeps its own width (`layout.sourceWidth`); the other three share one, dragged from the panel's right edge (`layout.sideWidth`). With the slot empty and the Bench away the stage runs from the rail to the edge.
- The Memory tab is always present and says when a circuit declares no `rom` or `ram`. The clock has a pin, a frequency and two buttons, and no slider. A pin wider than eight bits shows a value field and folds its bit cells behind a Bits button.
- A chip face's port is chosen from a list of the module's own pins, not typed.
- The Library lists Mine, Tour, Examples; the open project carries its file count and its rename, duplicate, delete and new-file buttons on a row of its own. The Agent panel shows the prompt its button copies.
- The status pill reads `compiled · 0 problems` in place of the artifact's size, which stays on the Download button.
- On a phone the bar keeps Share and More; Download and the theme are rows of the More sheet, the canvas has a strip of pin chips under it, and the console's prompt sits at the bottom with a Run button.

**Rationale.** The boards were the agreed design, and the first build had kept older controls wherever the script already bound to them.

**The states were matched one by one, desktop and phone.** A second pass put every state of the page beside its board and closed what differed:

- A held column of a filtered truth table carries a "held" pill, the banner names the pins that are held and their values, and the view summary counts the input bits. A pin with no value reads "unset" in a dashed field, with no bit cells, until it is given one.
- A memory's address field is behind a "Jump…" button beside Load, Save and Clear, not in the pager; the word jumped to is outlined.
- A compiled-engine fault shows as a banner over the Live canvas with a "Use the event engine" button, as a count in the status pill, and as a flag on the Bench's Engine tab; the Engine section keeps the engine's own messages.
- A face that cannot draw flags the Faces tab, counts in the section summary, and says which port to map.
- Renaming a file selects the stem and shows which key does what; an armed delete replaces the row it would remove. The refused share link is a strip under the top bar with the headline set apart. The Logisim notice dims the Bench and reads "no circuit".
- On a phone: Problems is a sheet over the region that is up, opened from the status pill; the truth cap has a row of its own with the raise button in it; the fault banner and the share banner stack their button under the text; rename offers Rename and Cancel buttons; the Bench, Agent and Settings read at 14 to 15 px.

**Not matched.** A memory keeps a Refresh button the boards do not draw. On a phone, the More sheet does not dim the page behind it, and Agent and Settings close with a cross where the boards draw a back arrow. The site-wide theme toggle keeps its own glyph.

### Not built: publishing circuits

A "Community" tab with published circuits was sketched as a future direction and is deliberately absent from the page.
