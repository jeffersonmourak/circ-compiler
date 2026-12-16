# The compiled engine

A circuit can run on either of two engines. The **event engine** (`lib/circuit.zig`, [simulation-engine.md](simulation-engine.md)) models every gate delay with an event queue; it is the default everywhere and the one to use when timing matters. The **compiled engine** (`lib/compiled/`) gives the settled value of every signal after each host step and nothing in between. It exists for speed: on the SAP-1 it runs a clock cycle in about a tenth of the time.

The gates in the source remain the single source of truth for both. The compiled engine has no built-in flip-flop and recognises none: a latch is the gates that make it, run until they stop changing.

## What it computes

After each `setPin` (or `set` in `--sim`) the compiled engine leaves every signal at the value the event engine settles to after the same step. Every node keeps a value a host can read, so a canvas, a data panel, or `storeOutputs` shows the same settled circuit under either engine.

It does not compute what happens during a step. There are no delays, no glitches, no event times, and `run` has nothing to drain.

## CHIP, the program

The compiler lowers the flat topology to **CHIP**, the Circ Hardware Intermediate Program, and writes it into every artifact as the `circ.program.v0` custom section, after the two topology sections. `lib/compiled/compile.zig` builds it; `lib/compiled/program.zig` defines and checks its encoding (magic `CHIP`, version 1); `lib/compiled/machine.zig` runs it.

A CHIP program holds:

- **Slots.** One `(value, defined)` pair of 64-bit words per signal. A pin, wire, led or output pin with a single driver of its own width holds no slot of its own: it shares its driver's. The SAP-1's 4,894 components need 2,362 slots.
- **Operations.** One per remaining component: `not`, `and`, `slice`, `concat`, `memrd` (a memory's read), and `dom` (the dominant state of several drivers of one port). Each carries its width, so one operation serves a bus of any width.
- **Blocks.** The operations are ordered so each runs after its inputs. Operations that feed one another form a *loop block*; the rest form straight blocks.
- **Memories and root inputs**, with the sampling table described under "Ram writes".

The machine keeps one dirty bit per operation. A step marks the operations that read the driven pin, and the machine runs marked operations in order; an operation whose slot changes marks its readers. A straight block is swept once. A loop block is swept until a sweep runs nothing.

## Loops

A loop of gates can settle in more than one state, and the order in which the gates are evaluated picks the state. The event engine's delays pick one; the compiled engine must pick the same.

It orders the operations of a loop by the earliest time a change at a root input can reach them, counted in the event engine's own delays (5 for a gate or a memory, 1 for a wire, an output pin, a slice or a concat, 0 for a sub-circuit's input pin), and breaks ties by source order. This order is a heuristic, not a proof. `tests/compiled/side_by_side_test.zig` is what holds it to the event engine: it runs both engines and compares every signal after every step.

A loop that has not settled after 1,000,000 operations in one step (the event engine's own settle budget) is an oscillator, and a fault.

## Ram writes

A `ram` stores on a rising clock, and it stores what its `we`, `addr` and `din` hold at that instant. When one step both raises the clock and changes one of those ports, the answer depends on which arrives first. The compiler settles this ahead of time where it can. For each ram, each port and each root input it compares two bounds, again in the event engine's delays:

- the port's latest change is no later than the clock's earliest: the ram stores the **new** value;
- the port's earliest change is later than the clock's latest: the ram stores the **old** value (the common case of a ram clocked beside the register that feeds it);
- otherwise the two overlap, and the step is a **race**.

A path through a loop has no latest bound. A step with no root input behind it (a host write to a memory) has no bounds at all.

## Faults and the strict setting

Two things can go wrong in a step: a ram race, and a loop that does not settle. The strict setting decides what follows.

- **Strict.** The step fails. The fault names the place: the ram, or a gate inside the loop with the loop's size. The engine then refuses further work until it is rebuilt, as the event engine does when its settle budget runs out. The CLI, the sim protocol and `circ-test` run strict unless asked otherwise.
- **Not strict.** The engine records one warning per place and continues with the affected values undefined: the loop's signals, or every ram cell the write could have reached. The playground runs this way: it asks the runtime once a frame how many faults there are, and shows each with the place it names.

The undefined-value behavior of the non-strict setting is **provisional**; see [decisions/compiled-engine.md](decisions/compiled-engine.md).

## Where the two engines differ

These are all the divergences known. The side-by-side test counts each one rather than ignoring it.

| Divergence | What happens |
| --- | --- |
| Anything during a step | Not modelled. Only settled values agree. |
| A ram race | A fault, as above. On the SAP-1 about one random input step in a hundred races (pokes at `prog`, `write` and the switches); loading and running a program never does. |
| A glitch pulse on a ram clock | The event engine can see a clock pulse that begins and ends inside one step, and write on it. The compiled engine sees the clock only before and after. This is **not detected**. A sound check would have to flag every step that reaches a ram clock along two paths of different length, which on the SAP-1 is every change of `prog`; it was judged worse than the divergence. In the side-by-side test every such write also raced and was reported; none went unreported. |
| An oscillator | Both engines fail, each by its own budget, with different messages. |

## Choosing the engine

| Surface | How |
| --- | --- |
| CLI and sim protocol | `circ-compile in.circ --sim --engine=compiled` (default `event`). Strict; `--engine-strict=off` turns that off. The handshake names the engine, and `faults` lists what it met. See [sim-protocol.md](sim-protocol.md). |
| Playground | The gear in the footer, under Simulation. The choice is stored with the reader's settings and rebuilds the session. A share link can ask for the compiled engine with the `compiled` token of its `ui` key; that holds for the project the link opens and leaves the stored setting alone. The page runs the compiled engine not strict and shows each fault in a notice at the foot of the view; Reset clears it. |
| `circ-test` | `Dut.load(path, { engine: "compiled" })` in TypeScript, `Dut.loadWith(gpa, path, .{ .engine = .compiled })` in Zig; `strict` defaults to true, and `faults()` reads the list. |
| Artifact | Copy the `circ.program.v0` section through `program_alloc`, call `selectEngine(1, strict)`, then `init`. See [wasm-api.md](wasm-api.md). |

## Cost

Measured on the SAP-1 running its count program, one clock cycle (two steps), on an Apple M1 Max:

| | Event engine | Compiled engine |
| --- | --- | --- |
| Native | 103 µs | 9.9 µs |
| WebAssembly (Node 24) | 152 µs | 14.4 µs |
| WebAssembly (Chrome 159) | 155 µs | 13.8 µs |

In the playground the Clock panel drives edges for at most 8 ms of each frame. On the event engine that caps the SAP-1 near 3.9 kHz, under the panel's 10 kHz maximum. On the compiled engine the panel offers up to 100 kHz. The SAP-1 holds 30 kHz at 120 frames a second and tops out near 41 kHz, where the 8 ms are spent and the page falls to about 82 frames a second.

The compiled engine runs about 1,600 operations per cycle, as many as the event engine commits events. An artifact grows by its program (64 KB for the SAP-1, on 720 KB) and by the interpreter in the runtime (16 KB).

## The proof

`zig build test-side-by-side` (part of `zig build test`) runs both engines over:

- the four SAP-1 programs under `tests/fixtures/compiled/sap1/`, 6,000 clock cycles each;
- 60,000 random input steps on the SAP-1, one in eight of them partly undefined;
- every fixture circuit that compiles and has an input (248, 24 of them with loops), 3,000 random steps each.

It compares every signal after every step and fails on any difference outside the table above. `tests/sim/golden_test.zig` also replays every `--sim` golden on the compiled engine and expects the same transcript.
