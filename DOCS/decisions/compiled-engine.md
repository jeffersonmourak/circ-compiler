# The compiled engine

A second engine beside the event engine. [`../compiled-engine.md`](../compiled-engine.md) describes how it works; this file records why it is shaped as it is. The measurements behind these decisions are preserved on the `study/engine-speed` branch (`study/README.md`).

### A second engine, not a faster first one

**Decision.** The event engine stays as it is and stays the default everywhere. A second, compiled engine runs the same flat topology and gives settled values only. A host chooses per session.

**Rationale.** On the SAP-1, 85% of the event engine's work is the clock rippling through flip-flops that do not change. Making that fast inside an event queue means recognising flip-flops or memoizing module responses, and both put a second truth beside the gates. Evaluating gates in order, with no queue, costs a tenth as much per gate and needs neither. The price is everything that happens between two settled states, which the event engine keeps.

**Alternatives.** Memoizing sub-circuit responses in the event engine was measured (a 97% hit rate at the flip-flop level) and dropped: an estimated 1.8 to 3.4 times faster against a measured 10 times, with exact replay of in-flight events as its risk. A built-in flip-flop primitive was ruled out from the start.

### Settled values after each step, nothing in between

**Decision.** The compiled engine's contract is the value the event engine settles to after each host step. It models no delay, no glitch and no event time.

**Rationale.** This is the one contract both engines can be held to, signal for signal, by running them side by side.

### CHIP: the compiler emits the program, the runtime interprets it

**Decision.** The compiler lowers the topology to CHIP, the Circ Hardware Intermediate Program, and writes it as a third custom section, `circ.program.v0` (magic `CHIP`). The runtime decodes, checks and interprets it. Translating CHIP to WebAssembly is deferred.

**Rationale.** Ordering a circuit needs graph work (strongly connected components, shortest and longest paths) that belongs in the compiler, not in every artifact's runtime. An interpreter with skipping already reaches 14 µs per SAP-1 cycle in WebAssembly, three times inside what 10 kHz needs. Straight-line translated code measured about the same on this circuit, because skipping idle gates matters more than removing dispatch.

**Alternatives.** Building the program in the runtime from the `.min` section would spare the 64 KB section and cost every artifact the builder. Packing many one-bit gates into one 64-bit operation was rejected for a single machine: 2,233 of the SAP-1's 2,353 operations are one bit wide, but their inputs are scattered, and gathering them costs more than it saves.

### Loops are ordered by the event engine's arrival times

**Decision.** Inside a feedback loop, operations run in order of the earliest time a change at a root input can reach them, in the event engine's delays, with ties in source order. No circuit is refused for being unprovable. A mandatory side-by-side test guards the order.

**Rationale.** A loop can settle in more than one state. On a mux-style master-slave latch (`tests/fixtures/circuits/feedback_register.circ`) a depth-first order loses the stored bit that the event engine keeps; the arrival order agrees with the event engine on every fixture and program tested. The textbook safety check, ternary simulation, would refuse every master-slave flip-flop.

### A ram samples by path bounds, and an overlap is a race

**Decision.** For each ram port and each root input the compiler records whether the port settles before the clock can rise, cannot move until it has, or neither. The machine stores the new value, the old value, or reports a race.

**Rationale.** Sampling after the step alone is wrong for the ordinary synchronous design, a ram clocked beside the register that feeds it: the event engine, like hardware, stores the old value. Sampling before the step alone is wrong when data settles first. The bounds decide both without modelling time.

### Strict by default; the non-strict fallback is provisional

**Decision.** A ram race or a loop that does not settle is a fault. Strict (the CLI, the sim protocol, `circ-test`): the step fails with an error that names the place and suggests the event engine. Not strict (the playground): one warning per place, and the affected values become undefined, the loop's signals or the ram cells the write could have reached.

**Provisional.** The undefined-value behavior is a placeholder. It is marked `PROVISIONAL` in `lib/compiled/machine.zig`, and the maintainer may replace it.

### The sim protocol names the engine only when it is the compiled one

**Decision.** `--engine=compiled` appends `engine=compiled strict=on|off` to the handshake's `ready` line. A session on the event engine prints the line it always has. `--engine-strict=on|off` sets strict, and a `faults` verb lists what the engine met.

**Rationale.** Released `circ-test` bindings match the `ready` line exactly, so a field added for every session would break them against a new compiler. A client that asks for the compiled engine is new by definition and can read two more fields. `--strict` already belongs to `--truth-table`, hence the longer name. A session that is not strict answers `ok` to a step that warned, because the protocol is one reply per command; `faults` is how a client learns of it.

### The playground offers the compiled engine as a setting, not strict

**Decision.** The playground's settings choose the engine; the event engine is the default. The page loads the compiled engine with `selectEngine(1, 0)`. It asks `engineFaultCount()` once per animation frame, never once per clock edge, and reads the faults only when the count moves. Each is shown in a notice with the place it names. A reset builds a new runtime, which clears the notice.

**Rationale.** A reader exploring a circuit is better served by a picture with some signals unknown and a sentence that says why than by a session that stops. One call a frame costs nothing beside a clock that drives hundreds of edges in the same frame. Measured in Chrome 159 on the SAP-1 count program, a cycle costs 13.8 µs on the compiled engine against 154.5 µs, and the Clock panel holds its 10 kHz maximum (9,999 Hz measured at 120 frames a second, canvas and Data panel open) where the event engine reaches about 3.9 kHz.

### `libcirc.wasm` may weigh 215,000 bytes gzipped

**Decision.** The site's budget for `libcirc.wasm` rises from 204,800 to 215,000 bytes gzip (`site/scripts/build-libcirc.ts`). The raw budget, 614,400, stands.

**Rationale.** `libcirc.wasm` embeds the runtime and now builds the CHIP program for every artifact it compiles. The interpreter and the program builder brought it from 190,453 to about 207,900 bytes gzip (501,401 to about 544,000 raw). Two attempts to shrink the interpreter (one copy of the sweep, a size-optimized build of it) saved under 1 KB and were dropped. The maintainer chose to raise the budget rather than spend more time trimming now.

### A glitch on a ram clock is a known divergence

**Decision.** A clock pulse that begins and ends inside one step is not detected. It is documented as a divergence.

**Rationale.** The only sound check without timing flags every step that reaches a ram clock along two paths of different length. On the SAP-1 that is every change of `prog`, so strict mode could not load a program.

### Later

Not designed, only noted.

- **Translation.** CHIP to WebAssembly, when the interpreter is the limit.
- **Splitting a large machine across cores.** For a machine the size of an NES, split by chip, with the compiler measuring each chunk's size and how many signals cross between chunks. Slower than real time is acceptable for that goal.
