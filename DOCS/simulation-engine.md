# Simulation Engine Reference

Source: [lib/circuit.zig](../lib/circuit.zig)

The engine is a pure Zig library: no WASM, no I/O, no JSON. It models a circuit as a directed graph and advances time with a min-heap event queue. The compiled `.wasm` runtime in `templates/main.zig` and the unit tests in `tests/` are both clients of this same `Circuit` API.

All allocations route through `memory.allocator` from `lib/memory.zig`. The engine itself takes no per-call allocator parameter. On every target it is an `ArenaAllocator` over `std.heap.page_allocator` (wrapped in a counting allocator when the bench's `collect_metrics` option is on), so nothing the engine allocates is ever freed individually; `deinit` calls exist for symmetry and for the counting allocator's bookkeeping.

## Why the storage and value layers are split

Wire state used to live inline on every `Component` as a single-bit `State` enum. That worked for width-1 wires but baked the storage layout into the propagator. The engine has since been refactored into two layers:

- A **value type**, `BitVecState`, that carries `(value, defined, width)` and is the currency of every event, dedup check, gate evaluation, and listener callback.
- A **width-tiered Structure-of-Arrays pool** owned by `Circuit`, addressed by an opaque `PoolHandle`. Components carry a `state_handle` instead of an inline state field; reads and writes go through `Circuit.readState` / `Circuit.writeState`.

Widths 1 through 64 are all wired today; the engine allocates a pool tier on demand the first time it creates a component of that width. Lazy tier init keeps single-bit circuits at one allocated pool instead of 64. Most callers need only `readState` / `writeState` plus the `BitVecState` constructors and predicates; `Pool` is exposed but rarely used directly.

## Types

### `BitVecState`

```zig
pub const BitVecState = struct {
    value: u64,
    defined: u64,
    width: u8,

    pub fn undefined_(width: u8) BitVecState;
    pub fn low(width: u8)        BitVecState;
    pub fn high(width: u8)       BitVecState;

    /// General constructor used at the WASM host boundary (`setPin`); each
    /// bit of `defined` says whether the matching `value` bit is meaningful.
    pub fn fromRaw(value: u64, defined: u64, width: u8) BitVecState;

    pub fn equals(self: BitVecState, other: BitVecState) bool;
    pub fn flip(self: BitVecState) BitVecState;

    pub fn isHigh(self: BitVecState) bool;       // width=1 only
    pub fn isLow(self: BitVecState)  bool;       // width=1 only
    pub fn isUndefined(self: BitVecState) bool;  // any width

    pub fn fromInt(int: i32, width: u8) BitVecState;  // 0→low, 1→high, else→undefined (width=1)
    pub fn toInt(self: BitVecState) i32;              // low=0, high=1, undefined=2
    pub fn toTransportByte(self: BitVecState) u8;     // undefined=0, low=1, high=2 (declaration order)
    pub fn tagName(self: BitVecState) []const u8;     // "low" | "high" | "undefined"
};

pub const MAX_WIDTH: u8 = 64;
```

`undefined` models an undriven wire. Logic gates treat undefined inputs as absence of signal. Equality treats two undefined slots as equal regardless of the bits in `value`:

```
(a.defined == b.defined) AND ((a.value & a.defined) == (b.value & b.defined))
```

That preserves the old `State.undefined == State.undefined` rule, which the Phase-1 dedup in `propagate()` relies on (see the [Simulation step](#simulation-step) section below).

`toInt` and `toTransportByte` use **different** encodings. Neither is on the host-facing WASM API path anymore: the boundary now crosses `BitVecState` halves directly via `setPin(id, value, defined)` and the paired `getOutputValue(id)` / `getOutputDefined(id)` getters. `toInt` (`low=0, high=1, undefined=2`) survives as a width-1 convenience mirror of the historical `State` enum, used only by tests. `toTransportByte` is byte-identical to the old `@intFromEnum(State)` mapping (`undefined=0, low=1, high=2`) and `lib/transport.zig` uses it so the topology snapshot format need not learn new bytes.

### `ComponentType` and `Component.Kind`

```zig
pub const ComponentType = enum {
    input_pin_gate, not_gate, led, and_gate, wire, output_pin, slice, concat, memory,
};

pub const MemoryMode = enum { rom, ram };

/// Cell planes, one u64 per word, length `1 << addr_width`; allocated by
/// `Circuit.createComponent`. All-zero planes mean every cell is undefined.
pub const MemCells = struct { addr_width: u8, values: []u64, defined: []u64 };

const Kind = union(ComponentType) {
    input_pin_gate: struct { inputs: std.ArrayList(*Component) = .{} },
    not_gate:       struct { inputs: std.ArrayList(*Component) = .{} },
    led:            struct { inputs: std.ArrayList(*Component) = .{} },
    and_gate:       struct {
        inputs_a: std.ArrayList(*Component) = .{},
        inputs_b: std.ArrayList(*Component) = .{},
    },
    wire:           struct { inputs: std.ArrayList(*Component) = .{} },
    output_pin:     struct { inputs: std.ArrayList(*Component) = .{} },
    slice:          struct { from: ?*Component = null, lo: u8 = 0, hi: u8 = 0 },
    concat:         struct { operands: std.ArrayList(*Component) = .{} },
    memory:         *MemoryState,   // boxed so the union does not grow by ~56 bytes per component
};

pub const MemoryState = struct {
    mode: MemoryMode,
    cells: MemCells,
    addr: ?*Component = null,
    din: ?*Component = null,   // ram only
    we: ?*Component = null,    // ram only
    clk: ?*Component = null,   // ram only
    prev_clk: BitVecState = BitVecState.undefined_(1),
};
```

A memory kind is built through `memoryKind(mode, addr_width)`, which allocates the `MemoryState` box; `Circuit.createComponent` allocates the cell planes.

Backward edges are flat `std.ArrayList(*Component)` lists for the six list-input kinds (`and_gate` uses `inputs_a` / `inputs_b`; `input_pin_gate`, `not_gate`, `led`, `wire`, and `output_pin` use a single `inputs` list keyed by `"in"`); `slice` holds one `from` pointer, `concat` an ordered operand list, and `memory` one optional pointer per port. `output_pin` is the sub-circuit/root output primitive: it appears in the IR for every `output …` declaration and acts as a wire-with-a-name.

`slice` and `concat` are bit-shape kinds, not user-written primitives. The resolver lowers the language-level `a[lo..hi]`, `a[i]`, and `{a, b, ...}` signal sources into these kinds; users never write them directly.

- A `slice` reads `from`'s current state, masks to bits `[lo, hi)`, and shifts right by `lo`. The output's width is `hi - lo`. Bit-index `a[i]` lowers to a slice with `hi = lo + 1`.
- A `concat` ORs each operand into a running bit-position. Operands listed low-on-left: bits `[0, op0.width)` come from `op0`, bits `[op0.width, op0.width + op1.width)` from `op1`, and so on. The output's width is the sum of operand widths.

`memory` is the native `rom`/`ram` primitive. The engine has one kind carrying a `mode`; the wire format keeps two kinds (`rom=8`, `ram=9`). Its cells are two `u64` planes on the payload (never pool slots), and the pool slot holds the word presented on `out`: `cells[addr]` when every address bit is defined, otherwise fully undefined (`memoryReadOut`). Reads are asynchronous: an `addr` change re-evaluates `out` at gate delay.

`lib/topology/format.zig` owns the integer encoding the topology format uses (`ComponentKind`: `input_pin=0`, `not_gate=1`, `and_gate=2`, `wire=3`, `led=4`, `output_pin=5`, `slice=6`, `concat=7`, with `rom=8` and `ram=9` reserved for memories); the runtime interpreter maps those bytes onto `Component.Kind` when it materialises the topology.

Per-kind port names:

| Kind             | Input ports                                | Output port |
|------------------|--------------------------------------------|-------------|
| `input_pin_gate` | `"in"` (sub-circuit only)                  | `"out"`     |
| `not_gate`       | `"in"`                                     | `"out"`     |
| `and_gate`       | `"a"`, `"b"`                               | `"out"`     |
| `wire`           | `"in"`                                     | `"out"`     |
| `output_pin`     | `"in"`                                     | `"out"`     |
| `led`            | `"in"`                                     | `"out"`     |
| `slice`          | `"in"`                                     | `"out"`     |
| `concat`         | `"operand_0"`, `"operand_1"`, … one per op | `"out"`     |
| `memory`         | `"addr"`; a `ram` also `"din"`, `"we"`, `"clk"` (refused on a `rom`) | `"out"`     |

### `Component`

```zig
pub const Component = struct {
    id: u32,
    kind: Kind,
    /// Opaque handle into the width-tiered pool owned by `Circuit`. Reads
    /// and writes go through `Circuit.readState` / `Circuit.writeState`.
    /// Populated by `Circuit.createComponent` after `Component.init` returns.
    state_handle: PoolHandle = .{ .tier = 0, .slot = std.math.maxInt(u32) },
    /// Forward edges. Every kind has exactly one output port (`"out"`), so
    /// the per-port map collapses to a single slice.
    outputs: std.ArrayList(*Component) = .{},
    /// One replaceable pending output transaction for an inertial gate.
    pending_value: u64 = 0,
    pending_defined: u64 = 0,
    pending_generation: u32 = 0,

    pub fn init(id: u32, kind: Kind) !*Component;
    pub fn deinit(self: *Component) void;
    pub fn port(self: *Component, portName: []const u8) ComponentPortReference;
};
```

The `state_handle` default (`slot = maxInt(u32)`) is a sentinel: reads against it trap on the null-tier unwrap in `Circuit.readState` (tier 0 is never allocated), before reaching `Pool.read`. This catches the "constructed a Component without going through `Circuit.createComponent`" mistake.

`Component` no longer carries an `output_state` field. To read a component's current wire value, use `circuit.readState(component.state_handle)`.

`ComponentPortReference` is a tuple (`pub const ComponentPortReference = struct { *Component, []const u8 }`) produced by `component.port("name")` and consumed by `Circuit.connect`.

### `Event` / `EventQueue`

```zig
pub const Timestamp = u64;

pub const Event = struct {
    timestamp: Timestamp,
    component: *Component,
    new_state: BitVecState,
    generation: u32 = 0, // non-zero for replaceable gate transitions
    sequence: u64 = 0,   // deterministic same-timestamp insertion order
};
```

Events live in a min-heap (`std.PriorityQueue`) ordered by `(timestamp, sequence)`, so the earliest event always fires first and transport collisions at one timestamp follow insertion order. A non-zero `generation` identifies the one live pending transition for an inertial gate; replaced or cancelled generations remain harmless stale queue entries.

### `PoolHandle` and `Pool`

```zig
pub const PoolHandle = struct {
    tier: u8,
    slot: u32,
};

pub const Pool = struct {
    width: u8,
    next_slot: u32 = 0,
    values:  std.ArrayList(u64) = .{},
    defined: std.ArrayList(u64) = .{},

    pub fn init(width: u8) Pool;
    pub fn deinit(self: *Pool) void;
    pub fn allocateSlot(self: *Pool) !u32;
    pub fn read(self: *const Pool, slot: u32) BitVecState;
    pub fn write(self: *Pool, slot: u32, state: BitVecState) void;
};
```

The width-1 pool packs 64 slots per `u64` word across two parallel buffers (one for value bits, one for defined bits); the pools for widths 2–64 use one `u64` per slot in each buffer. The two buffers grow together; `allocateSlot` is the only growth site and always appends to both, so length-mismatch is structurally impossible.

`PoolHandle.tier` selects which pool to dispatch to. The convention is `tier == width`; tier 0 is unused, and tiers 1..64 each carry their own pool, lazily allocated the first time a component of that width is created. Width is recovered from the handle's tier, not stored on the handle's body, so handles stay 8 bytes.

You rarely construct `Pool` or `PoolHandle` directly; `Circuit.createComponent` allocates a slot and stamps the handle onto the new component.

### `Circuit`

```zig
pub const Circuit = struct {
    settle_failed: bool = false,
    nodes: std.ArrayList(*Component),
    event_queue: EventQueue,
    next_id: u32 = 0,
    current_time: Timestamp = 0,
    listener: ?*const fn (component: *Component, new_state: BitVecState) void = null,
    /// Scratch buffer reused across propagate() calls so the first append in
    /// each propagation does not reallocate from zero capacity.
    changed_at_step: std.ArrayList(*Component) = .{},
    /// Same-timestamp candidates retained through inertial validation.
    staged_at_step: std.ArrayList(StagedEvent) = .{},
    next_generation: u32 = 1,
    /// Width-tiered SoA pool for wire state. Each entry is `?Pool`, lazily
    /// allocated the first time a component of that width is created.
    /// Indexed by tier where `tier == width`; tier 0 is unused.
    tiers: [MAX_WIDTH + 1]?Pool,
    /// Benchmark counters. Zero-sized (`void`) outside the bench build, so
    /// shipping and test builds carry zero bytes and zero instructions on
    /// the metrics path.
    metrics: if (COLLECT_METRICS) Metrics else void,
};
```

`listener` is an optional callback fired by `notifyStateChange` once per Phase-2 visit of a downstream component during propagation, regardless of whether the visit flipped the component's stored state. The compiled WASM runtime does **not** install one; hosts poll `getOutputValue` / `getOutputDefined` after `run()` returns. The callback is intended for native test harnesses and tooling.

### `Metrics`

```zig
pub const COLLECT_METRICS: bool = @import("build_options").collect_metrics;

pub const Metrics = struct {
    events_popped: u64    = 0,
    events_committed: u64 = 0,
    recalcs: u64          = 0,
    peak_queue: u64       = 0,
    final_time: u64       = 0,
};
```

`COLLECT_METRICS` is `true` only for `zig build bench`; production WASM and `zig build test` get the `void` branch and dead-code-strip every counter bump. Outside an `if (COLLECT_METRICS)` block, touching `circuit.metrics.foo` is a compile error (the comptime gate enforces itself).

See `DOCS/benchmark.md` for what the bench does with these counters.

## API

### Construction and teardown

```zig
pub fn init() !Circuit;            // no allocator parameter; uses memory.allocator
pub fn deinit(self: *Circuit) void;
```

`deinit` walks `nodes` and calls `Component.deinit` on each (which frees its input lists), drops the event queue, releases the `changed_at_step` and `staged_at_step` scratch buffers, and iterates the `tiers: [MAX_WIDTH + 1]?Pool` array, tearing down every lazily-allocated tier in place.

### State storage

```zig
pub fn allocateStateSlot(self: *Circuit, width: u8) !PoolHandle;
pub fn readState(self: *const Circuit, handle: PoolHandle) BitVecState;
pub fn writeState(self: *Circuit, handle: PoolHandle, state: BitVecState) void;
```

Tier dispatch happens exactly once per read/write, so every layer above these three functions sees only the value type. Any width in `[1, 64]` is legal; out-of-range widths trap via the dispatcher.

You rarely call `allocateStateSlot` yourself: `Circuit.createComponent` does it as part of publishing a new component.

### Component creation

```zig
pub fn createComponent(self: *Circuit, kind: Component.Kind, width: u8) !*Component;
```

Allocates a `Component`, assigns a monotonically increasing `id`, allocates its state slot via `allocateStateSlot(width)` (tier `width`), stamps the handle onto the component, and appends it to `self.nodes`. The IDs are dense integers `0..nodes.len`, exactly what the topology format and the compiled WASM runtime use.

### Connections

```zig
pub fn connect(
    self: *Circuit,
    from: ComponentPortReference,
    to: ComponentPortReference,
) !void;
```

Idiomatic call form:

```zig
try circuit.connect(producer.port("out"), consumer.port("in"));
```

`connect` updates **both** directions: it appends `to` to `from.outputs`, and the appropriate per-kind input list on `to` (selected by the destination port name: `"in"` for most kinds, `"a"` / `"b"` for `and_gate`) gains `from`. This lets propagation walk forward edges to find downstream components, and gate evaluation walk backward edges to read driving signals.

Invalid destination port names return `error.InvalidInputPort`.

### Signal injection

```zig
pub fn propagateEvent(
    self: *Circuit,
    component: *Component,
    new_state: BitVecState,
) !void;
```

Enqueues an event for `component` at `current_time + PROPAGATION_DELAY`, then immediately calls `propagate()` itself (it does not just enqueue). Used by the runtime's `setPin` glue.

An input pin with a driver is not the host's to set: the call returns `error.DrivenPin` and changes nothing (see "Boundary pins" below).

**No-op short-circuit.** When `readState(component.state_handle).equals(new_state)`, the call skips both the enqueue and the propagate pass, only advancing `current_time` by `PROPAGATION_DELAY`. The timing model and `final_time` counter still match what a full enqueue-and-drain would have produced. This matters in practice because the truth-table corpus driver writes every input pin on every vector; without the short-circuit, fixtures like `and_6bit` spend most of their pops on events that would not have changed state.

### Simulation step

```zig
pub fn propagate(self: *Circuit) !void;
```

Drains the event queue in **two-phase batches per timestamp**. For each distinct timestamp `T` in ascending order:

1. **Phase 1 (stage and commit):** advance `current_time = T`, pop every queued event at timestamp `T`, discard stale gate generations, and stage the remaining candidates in insertion order. Project the candidates into the state pool, then resolve gate acceptance in simultaneous rounds against their post-`T` inputs. Commit the supported candidates and remember the components that changed in `changed_at_step`.
2. **Phase 2 (notify):** walk every changed component's `outputs` list, call the internal `recalculateAndReschedule` on each downstream component, then fire `notifyStateChange` for the optional listener.

The batching is load-bearing: a downstream gate with multiple upstream events at the same `T` would otherwise read partially-updated upstream state in step 2, compute a transient value, and let the next event's dedup check silently drop the corrective re-enqueue, leaving the gate stuck on the wrong final value. Staging extends that rule to pending gate outputs: a gate event cannot commit from an old input snapshot while its correcting input event commits at the same timestamp.

Stops when the queue is empty.

### Gate evaluation (internal)

```zig
fn recalculateAndReschedule(
    circuit: *Circuit,
    component: *Component,
    queue: *EventQueue,
    current_time: Timestamp,
) !void;
```

Takes the circuit as its first parameter so it can resolve input components' `state_handle`s through `circuit.readState`. Recomputes the expected output of `component` from its current inputs. If the result differs from the component's stored state (read via `readState`), schedules a new event at `current_time + delay(component)`. Per-kind rules:

```
not_gate    → flip(dominant("in"))
and_gate    → low if either of "a"/"b" is low
              undefined if either is undefined
              else high
wire        → first defined input on "in" (collapsed via dominant)
output_pin  → dominant("in")
input_pin   → host-driven at the root; a sub-circuit's pin is folded into its
              driver and never evaluated (see "Boundary pins")
led         → mirrors dominant("in"); propagates downstream like a wire
```

Delays:

```zig
const PROPAGATION_DELAY: Timestamp = 5;
const WIRE_PROPAGATION_DELAY: Timestamp = 1;
```

`wire`, `output_pin`, `led`, `slice`, and `concat` use the wire delay; `not_gate`, `and_gate`, and `memory` use the gate delay. A host drive of a root input pin takes effect one gate delay after the call. A sub-circuit's input pin has no delay. A chain of `N` gates plus `M` wire-delay components (`wire`, `output_pin`, `led`, `slice`, `concat`) settles after `N*5 + M*1` time units.

| Element | Delay | Kind |
| --- | --- | --- |
| `not_gate`, `and_gate` | 5 | inertial |
| `memory` (`rom`, `ram`) | 5 | transport |
| root input pin, from the host's drive | 5 | transport |
| `wire`, `slice`, `concat`, `led`, `output_pin` | 1 | transport |
| sub-circuit input pin | 0 | folded into its driver |

### Boundary pins

Splitting a circuit into files does not change its behavior. A sub-circuit's pins name signals; they are not circuit elements, so the same gates settle at the same times whether they are written inline, wrapped in a module, or wrapped in modules inside modules.

The two directions reach that rule differently:

- **Outputs.** The flattener never routes a signal through a sub-circuit's output pin. A parent that reads `inst.q` is connected to the component that drives `q` inside the module. The output pin itself is a leaf that lags its driver by one wire delay, for display.
- **Inputs.** The flattener emits a sub-circuit's input pin as an `input_pin_gate` with one driver, and connects the module's gates to the pin. The engine takes it out of the graph before the first propagation: `Circuit.foldBoundaryPins` makes the pin share its driver's state slot and moves the pin's consumers into the driver's `outputs`, at the pin's position. A chain of pins, one per nesting level, lands on the one real driver.

A folded pin keeps its id and reads as its driver does at every instant. It is never evaluated and no event is ever scheduled for it. The fold runs lazily, at the start of the first `propagate()` or `propagateEvent()` after a `connect()`, because the flattener emits a pin's consumers before the pin's driver.

A pin is folded only when it has exactly one driver of its own width; the validator guarantees both (`E003`, `E014`). A pin with several drivers, or one of another width, stays what it was: a relay with the gate delay.

**Rings.** Pins that drive one another in a ring have no driver to land on. The validator rejects such a circuit (`E008`: pins, wires, slices, concats, and `rom`s are transparent to the loop pass). For a topology that reaches the engine unvalidated, the fold leaves every pin of the ring, and every pin fed by it, as a delayed relay, so the ring cannot spin at one timestamp. A ring through a pin and a `wire` folds the pin into the wire, which then reads its own slot and finds nothing to change.

**Host drives.** Because a folded pin shares its driver's slot, a write to it would overwrite the driver's own output. `propagateEvent` therefore refuses any input pin that has a driver (`error.DrivenPin`), folded or not, and the runtime's `setPin` reports it as `-8`.

`tests/sim/boundary_timing_test.zig` holds the rule: a combinational circuit, a cross-coupled NOR latch, and a D flip-flop, each written inline, in one module, and in two nested modules, must produce the same output waveform, transition for transition and timestamp for timestamp.

`not_gate` and `and_gate` use inclusive inertial delay. Each gate retains one pending target and its original deadline while repeated evaluations request the same target; a changed target replaces it, and returning to the committed state cancels it. At the deadline, Phase 1 validates the target against the staged post-timestamp inputs before commit. An unsupported transition is rejected, so an input pulse whose width is less than or equal to the gate delay does not propagate. Wire-like kinds remain transport-delayed. Pending state is component-wide for a multi-bit gate event.

Every other kind is transport-delayed: each change of its computed output is queued, and several can be in flight at once. Such a component counts its queued events (`transport_in_flight`) and remembers the last state queued. It schedules a new event when the computed state differs from its committed state, or from the last state queued while any is in flight. The second test matters for a memory, whose delay is longer than a wire's: a write queues the new word, and the address can move on before that event commits, to a cell holding what `out` already shows. Without the test nothing is queued behind the written word, and `out` stays on a word the addressed cell does not hold (`tests/fixtures/circuits/sim_ram_stale_read.circ`).

### Bounded settling

`Circuit.MAX_SETTLE_WORK` is 1,000,000 work units per `propagate()` call. Event pops (including stale events), inertial candidate validations, downstream evaluations, and rejected-target recalculations consume the same budget. It bounds repeated feedback without changing the per-timestamp commit/evaluate ordering of circuits that settle.

Exhaustion returns `error.NoSettle`, sets `settle_failed`, and clears the pending event queue and timestamp scratch list. Subsequent propagation or memory mutations refuse until the circuit is rebuilt. `readState` returns undefined for a failed circuit so a partially processed timestamp cannot be mistaken for a settled value. Direct engine memory planes may contain partial writes and must not be consumed after failure. The CLI refuses value reads until reset; the WASM facade masks them as undefined and exposes `getSimulationStatus()`.

This is a deterministic safety cap, not static oscillation analysis. `E008` still permits gate-based latches. Inclusive inertial delay lets the reported `feedback_register.circ` suppress its equal-delay handoff pulse and settle; a gated oscillator still exercises failure, and the site's SR latch exercises successful set/hold/reset behavior.

### State snapshot

```zig
pub fn encodeState(self: *Circuit) ![]u8;
```

Allocates and returns a buffer encoding every component's `(state, kind, id)` triplet via `lib/transport.zig`. Width-1 circuits only (`toTransportByte` asserts `width == 1`), and the encoder truncates the id to one byte. Caller owns the slice and must free it with the engine's allocator. Used by tooling and the experimental `--emit-zig` runtime (`lib/emit/runtime.zig`'s `getStateSnapshot`); not wired into the default-compile WASM artifact.

### Debug printing

```zig
pub fn printState(self: *Circuit) void;
```

Iterates `nodes` and logs `(id, kind, tagName)` for each via `lib/log.zig`. Diagnostic helper; not part of any host-visible contract.

## Dominant state rule

```zig
fn calculateDominantState(
    circuit: *const Circuit,
    input_comp_list: std.ArrayList(*Component),
    width: u8,
) BitVecState;
```

Used by every multi-driver port read:

- Every bit that reads defined-`high` on **some** driver is locked high (wired-OR bus behaviour); the loop accumulates `value & defined` across all drivers rather than returning early.
- The remaining bits come from the last driver scanned (the loop unconditionally overwrites the running state on each iteration).
- Returns `undefined` if every driver is `undefined`.

The width=1 helpers (`isHigh`, `isLow`) are the comparison currency on scalar buses (the most common case). Multi-bit fan-in works the same way per bit: any `defined` bit set to high across the drivers wins; the dominant state is computed bit-parallel against the BitVecState `value` and `defined` fields.
