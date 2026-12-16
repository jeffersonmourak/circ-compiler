const std = @import("std");
const builtin = @import("builtin");
pub const memory = @import("memory.zig");
/// Raw memory image codec. Re-exported so every consumer reaches it as
/// `engine.memimage`; a second relative import from another module would
/// make Zig reject the file as belonging to two modules.
pub const memimage = @import("memimage.zig");
const transport = @import("transport.zig");

const log = @import("log.zig");

// Collect the sibling files' inline tests when this file is the test root.
test {
    _ = transport;
    _ = memimage;
}

/// Compile-time switch to include benchmark counters on `Circuit`. The
/// `build_options` module is supplied by `build.zig` per consumer: native and
/// WASM builds wire it to `false`; the `zig build bench` runner wires it to
/// `true`. When false, `Circuit.metrics` is `void` and every counter bump is
/// dead code stripped — production and test builds are byte-identical to a
/// metrics-free engine.
pub const COLLECT_METRICS: bool = @import("build_options").collect_metrics;

pub const Metrics = struct {
    events_popped: u64 = 0,
    events_committed: u64 = 0,
    recalcs: u64 = 0,
    peak_queue: u64 = 0,
    final_time: u64 = 0,
};

const PROPAGATION_DELAY: Timestamp = 5;
const WIRE_PROPAGATION_DELAY: Timestamp = 1;
const STAGED_INERTIAL_FLAG: u32 = 1 << 31;

const IN_PORT_NAME = "in";
const A_PORT_NAME = "a";
const B_PORT_NAME = "b";
const OUT_PORT_NAME = "out";
const OUTPUT_PIN_IN_PORT_NAME = "in";
const OUTPUT_PIN_OUT_PORT_NAME = "out";
const ADDR_PORT_NAME = "addr";
const DIN_PORT_NAME = "din";
const WE_PORT_NAME = "we";
const CLK_PORT_NAME = "clk";

fn calculateDominantState(circuit: *const Circuit, input_comp_list: std.ArrayList(*Component), width: u8) BitVecState {
    // Per-bit dominance: every bit position where some input reads
    // defined-high is locked high in the result; remaining bits come
    // from the LAST input's state. Reduces at width=1 to the previous
    // "any input reading high wins immediately, otherwise the last
    // input's state is dominant" rule (the early-return on isHigh was
    // an optimization; the bitwise form gives the same answer because
    // a locked-high bit overrides whatever the last input said there).
    var dominant_state = BitVecState.undefined_(width);
    var locked_high: u64 = 0;
    for (input_comp_list.items) |input_comp| {
        const s = circuit.readState(input_comp.state_handle);
        locked_high |= s.value & s.defined;
        dominant_state = s;
    }
    const m = widthMask(width);
    const high_mask = locked_high & m;
    const carry_value = dominant_state.value & dominant_state.defined & m;
    const carry_defined = dominant_state.defined & m;
    return .{
        .value = high_mask | carry_value,
        .defined = high_mask | carry_defined,
        .width = width,
    };
}

/// The word a memory presents on `out`: `cells[addr]` when every address
/// bit is defined, otherwise fully undefined. Shared by the recalc arm and
/// the host hooks so a host write and a combinational read cannot disagree.
/// Precondition: `comp.kind == .memory`.
pub fn memoryReadOut(circuit: *const Circuit, comp: *const Component) BitVecState {
    const m = comp.kind.memory;
    const width: u8 = comp.state_handle.tier;
    const addr_comp = m.addr orelse return BitVecState.undefined_(width);
    const addr_state = circuit.readState(addr_comp.state_handle);
    const addr_mask = widthMask(m.cells.addr_width);
    if ((addr_state.defined & addr_mask) != addr_mask) return BitVecState.undefined_(width);
    const index: usize = @intCast(addr_state.value & addr_mask);
    return .{
        .value = m.cells.values[index],
        .defined = m.cells.defined[index],
        .width = width,
    };
}

/// The cell planes of a memory component, or null for any other kind.
/// Hosts and tools read contents through this, never through the pool.
pub fn memoryCells(comp: *const Component) ?*const MemCells {
    return switch (comp.kind) {
        .memory => |m| &m.cells,
        else => null,
    };
}

fn recalculateAndReschedule(
    circuit: *Circuit,
    component: *Component,
    queue: *EventQueue,
    current_time: Timestamp,
) !void {
    // Width comes from the component's own state slot's tier (the
    // `tier = width` convention); the dispatch below stays in this width
    // throughout, and BitVecState ops compose with width-agnostic bit ops.
    const width: u8 = component.state_handle.tier;
    var calculated_state = BitVecState.undefined_(width);

    switch (component.kind) {
        .not_gate => |gate| {
            calculated_state = calculateDominantState(circuit, gate.inputs, width).flip();
        },
        .and_gate => |gate| {
            const aValue = calculateDominantState(circuit, gate.inputs_a, width);
            const bValue = calculateDominantState(circuit, gate.inputs_b, width);
            calculated_state = aValue.bitAnd(bValue);
        },
        .led => |led_internals| {
            calculated_state = calculateDominantState(circuit, led_internals.inputs, width);
            const current = circuit.readState(component.state_handle);
            if (!calculated_state.equals(current)) {
                if (comptime log.enabled(.info)) {
                    log.info("💡 LED (id={d}) state will be {s}", .{ component.id, calculated_state.tagName() });
                }
            }
        },
        .wire => |wire| {
            // Wire relays the first non-null input to the output. If
            // multiple inputs are connected, the wire takes the first
            // defined state.
            for (wire.inputs.items) |input_comp| {
                const s = circuit.readState(input_comp.state_handle);
                if (!s.isUndefined()) {
                    calculated_state = calculateDominantState(circuit, wire.inputs, width);
                    break;
                }
            }
        },
        .output_pin => |output_pin| {
            calculated_state = calculateDominantState(circuit, output_pin.inputs, width);
        },
        .input_pin_gate => |gate| {
            if (gate.inputs.items.len == 0) return;
            calculated_state = calculateDominantState(circuit, gate.inputs, width);
        },
        .slice => |s| {
            // Slice extracts bits [lo..hi) from `from`. Width equals
            // `hi - lo` and was set when the slice's state slot was
            // allocated; shift-right-by-lo and mask with widthMask(width)
            // give the canonical (value, defined) pair for the new width.
            if (s.from) |from| {
                const src = circuit.readState(from.state_handle);
                const m = widthMask(width);
                const shift: u6 = @intCast(s.lo);
                calculated_state = .{
                    .value = (src.value >> shift) & m,
                    .defined = (src.defined >> shift) & m,
                    .width = width,
                };
            }
        },
        .concat => |c| {
            // Concat ORs each operand's (defined-masked) state into
            // position by left-shifting by the running prefix sum of
            // operand widths. Per decision #4 the first operand occupies
            // the low bits, so iteration order is significant.
            var value: u64 = 0;
            var defined: u64 = 0;
            var prefix: u8 = 0;
            for (c.operands.items) |op| {
                const op_state = circuit.readState(op.state_handle);
                const shift: u6 = @intCast(prefix);
                value |= (op_state.value & widthMask(op_state.width)) << shift;
                defined |= (op_state.defined & widthMask(op_state.width)) << shift;
                prefix += op_state.width;
            }
            const m = widthMask(width);
            calculated_state = .{
                .value = value & m,
                .defined = defined & m,
                .width = width,
            };
        },
        .memory => |m| {
            if (m.mode == .ram) {
                // Edge detection runs in Phase 2, after every same-timestamp
                // event has been committed, and may run several times per
                // step (once per changed upstream). `prev_clk` is stored
                // before acting so the second call sees prev == now and
                // cannot fire again; updating it on every recalc also keeps
                // a `we`/`din` change while clk is high from ever writing.
                const now = if (m.clk) |c| circuit.readState(c.state_handle) else BitVecState.undefined_(1);
                const rising = bit0High(now) and bit0Low(m.prev_clk);
                m.prev_clk = now;
                if (rising) {
                    const we = if (m.we) |w| circuit.readState(w.state_handle) else BitVecState.undefined_(1);
                    if (bit0High(we)) {
                        if (m.addr) |a| {
                            const addr_state = circuit.readState(a.state_handle);
                            const addr_mask = widthMask(m.cells.addr_width);
                            if ((addr_state.defined & addr_mask) == addr_mask) {
                                const index: usize = @intCast(addr_state.value & addr_mask);
                                const d = if (m.din) |x| circuit.readState(x.state_handle) else BitVecState.undefined_(width);
                                const data_mask = widthMask(width);
                                // Partial-X din is stored as-is, canonical like Pool.write.
                                m.cells.defined[index] = d.defined & data_mask;
                                m.cells.values[index] = d.value & d.defined & data_mask;
                            }
                        }
                    }
                }
            }
            calculated_state = memoryReadOut(circuit, component);
        },
    }

    const current_state = circuit.readState(component.state_handle);
    if (isInertial(component)) {
        try circuit.scheduleInertial(component, calculated_state, current_time);
        return;
    }
    // A component with output events still in flight will not stay at
    // `current_state`: it will end on the last state scheduled. Comparing
    // against the current state alone drops a correction that happens to
    // equal it, and the stale event in flight then commits for good. A ram
    // shows it: a write schedules the new word, the address moves on inside
    // the ram's delay to a cell holding what `out` shows now, and nothing
    // is scheduled to take the written word back.
    const stale_in_flight = component.transport_in_flight != 0 and
        !(BitVecState{ .value = component.pending_value, .defined = component.pending_defined, .width = width }).equals(calculated_state);
    if (!current_state.equals(calculated_state) or stale_in_flight) {
        if (comptime log.enabled(.info)) {
            log.info(" - Component (id={d}, type={s}) output changed from {s} -> {s}. Scheduling new event.", .{ component.id, @tagName(component.kind), current_state.tagName(), calculated_state.tagName() });
        }

        // Memories are functional elements, not wiring: they take the gate
        // delay through the `else` arm.
        const delay = switch (component.kind) {
            .wire, .output_pin, .led, .slice, .concat => WIRE_PROPAGATION_DELAY,
            else => PROPAGATION_DELAY,
        };

        try queue.add(.{
            .timestamp = current_time + delay,
            .component = component,
            .new_state = calculated_state,
        });
        component.transport_in_flight += 1;
        component.pending_value = calculated_state.value;
        component.pending_defined = calculated_state.defined;
    }
}

/// Maximum wire width supported by `BitVecState` and the pool tiers. Width is
/// stored as `u8` for arithmetic convenience; the assertion in `widthMask`
/// keeps the legal range to 1..=64.
pub const MAX_WIDTH: u8 = 64;

/// Widest address a memory may take: 65,536 words keeps a memory's two
/// cell planes at ~1 MiB.
pub const MAX_ADDR_WIDTH: u8 = 16;

/// Width-agnostic wire state value type. Carries paired `value` / `defined`
/// bitmaps and an explicit `width` so equality, flip, and downstream rules
/// stay tier-agnostic. Width=1 is the only exercised case today; the next
/// issue lifts wider widths into the language without re-touching this code.
///
/// Equality treats two undefined slots as equal regardless of payload bits
/// in `value`: `(a.defined == b.defined) AND ((a.value & a.defined) ==
/// (b.value & b.defined))`. That preserves today's `State.undefined ==
/// State.undefined` semantics exactly, which the Phase-1 dedup at
/// `propagate()` relies on.
pub const BitVecState = struct {
    value: u64,
    defined: u64,
    width: u8,

    pub fn undefined_(width: u8) BitVecState {
        return .{ .value = 0, .defined = 0, .width = width };
    }

    pub fn low(width: u8) BitVecState {
        return .{ .value = 0, .defined = widthMask(width), .width = width };
    }

    pub fn high(width: u8) BitVecState {
        const m = widthMask(width);
        return .{ .value = m, .defined = m, .width = width };
    }

    pub fn equals(self: BitVecState, other: BitVecState) bool {
        if (self.width != other.width) return false;
        if (self.defined != other.defined) return false;
        return (self.value & self.defined) == (other.value & other.defined);
    }

    /// Flips defined bits within `width`; undefined bits stay undefined.
    /// Bits outside `width` are kept zero so `equals` stays canonical.
    pub fn flip(self: BitVecState) BitVecState {
        const m = widthMask(self.width);
        return .{
            .value = (~self.value) & m & self.defined,
            .defined = self.defined,
            .width = self.width,
        };
    }

    /// Bitwise AND with three-state semantics: a bit is low if either
    /// operand's bit is defined-low, high if both are defined-high, and
    /// undefined otherwise. Reduces to the existing width=1 AND predicate
    /// in `recalculateAndReschedule` for all nine three-state combinations.
    pub fn bitAnd(self: BitVecState, other: BitVecState) BitVecState {
        std.debug.assert(self.width == other.width);
        const m = widthMask(self.width);
        const high_mask = self.value & self.defined & other.value & other.defined;
        const low_mask = ((~self.value) & self.defined) | ((~other.value) & other.defined);
        return .{
            .value = high_mask & m,
            .defined = (high_mask | low_mask) & m,
            .width = self.width,
        };
    }

    /// Bitwise OR with three-state semantics: a bit is high if either
    /// operand's bit is defined-high, low if both are defined-low, and
    /// undefined otherwise. Dual of `bitAnd`.
    pub fn bitOr(self: BitVecState, other: BitVecState) BitVecState {
        std.debug.assert(self.width == other.width);
        const m = widthMask(self.width);
        const high_mask = (self.value & self.defined) | (other.value & other.defined);
        const low_mask = ((~self.value) & self.defined) & ((~other.value) & other.defined);
        return .{
            .value = high_mask & m,
            .defined = (high_mask | low_mask) & m,
            .width = self.width,
        };
    }

    /// Bitwise XOR with three-state semantics: a bit is defined iff both
    /// operands' bits are defined; its value is `self.value ^ other.value`
    /// within the both-defined mask. Any undefined input bit propagates as
    /// undefined regardless of the other operand.
    pub fn bitXor(self: BitVecState, other: BitVecState) BitVecState {
        std.debug.assert(self.width == other.width);
        const m = widthMask(self.width);
        const both_defined = self.defined & other.defined;
        return .{
            .value = (self.value ^ other.value) & both_defined & m,
            .defined = both_defined & m,
            .width = self.width,
        };
    }

    /// Width=1 helper: defined and value bit set.
    pub fn isHigh(self: BitVecState) bool {
        std.debug.assert(self.width == 1);
        return (self.defined & 1) != 0 and (self.value & 1) != 0;
    }

    /// Width=1 helper: defined and value bit clear.
    pub fn isLow(self: BitVecState) bool {
        std.debug.assert(self.width == 1);
        return (self.defined & 1) != 0 and (self.value & 1) == 0;
    }

    /// Any-width helper: every bit is undefined.
    pub fn isUndefined(self: BitVecState) bool {
        return self.defined == 0;
    }

    /// Transport-wire encoding for the WASM API contract. Width=1 only:
    /// undefined=0, low=1, high=2. Matches the byte values that
    /// `@intFromEnum(State)` produced when wire state lived inline on
    /// `Component` (declaration order: undefined, low, high).
    pub fn toTransportByte(self: BitVecState) u8 {
        std.debug.assert(self.width == 1);
        if (self.defined == 0) return 0;
        if ((self.value & 1) == 0) return 1;
        return 2;
    }

    /// Build a BitVecState from raw `(value, defined)` pair as supplied
    /// by the WASM host. Both inputs are masked to the active width so
    /// hosts cannot smuggle bits past `width` (per S9.1 decision: mask
    /// silently rather than trap).
    pub fn fromRaw(value: u64, defined: u64, width: u8) BitVecState {
        const m = widthMask(width);
        return .{ .value = value & m, .defined = defined & m, .width = width };
    }

    /// Width=1 mirror of `State.fromInt`: 0→low, 1→high, else→undefined.
    /// Used by the truth-table driver, which today calls `State.fromInt`
    /// per input vector bit.
    pub fn fromInt(int: i32, width: u8) BitVecState {
        std.debug.assert(width == 1);
        if (int == 0) return low(1);
        if (int == 1) return high(1);
        return undefined_(1);
    }

    /// Width=1 mirror of `State.toInt`: low=0, high=1, undefined=2. Distinct
    /// from `toTransportByte` (which uses the enum-declaration order).
    pub fn toInt(self: BitVecState) i32 {
        std.debug.assert(self.width == 1);
        if (self.isLow()) return 0;
        if (self.isHigh()) return 1;
        return 2;
    }

    /// Short label for logs and debug dumps. At width=1 matches the
    /// names the old `State` enum carried ("undefined", "low", "high")
    /// so log scrubbing doesn't have to learn a new vocabulary. At
    /// wider widths returns "multi-bit" because the value/defined pair
    /// doesn't reduce to a single label and the call sites are debug
    /// logs that don't need the full bit pattern.
    pub fn tagName(self: BitVecState) []const u8 {
        if (self.width != 1) return "multi-bit";
        if (self.isUndefined()) return "undefined";
        if (self.isLow()) return "low";
        return "high";
    }
};

fn widthMask(width: u8) u64 {
    std.debug.assert(width >= 1 and width <= MAX_WIDTH);
    if (width == 64) return std.math.maxInt(u64);
    return (@as(u64, 1) << @as(u6, @intCast(width))) - 1;
}

/// Bit-0 level tests for control signals (`we`, `clk`). Width-agnostic on
/// purpose: `isHigh`/`isLow` assert `width == 1`, and a hand-built topology
/// may drive a control port from a wider signal.
fn bit0High(s: BitVecState) bool {
    return (s.defined & 1) != 0 and (s.value & 1) != 0;
}

fn bit0Low(s: BitVecState) bool {
    return (s.defined & 1) != 0 and (s.value & 1) == 0;
}

pub const Timestamp = u64;

pub const Event = struct {
    timestamp: Timestamp,
    component: *Component,
    new_state: BitVecState,
    /// Non-zero only for a logical gate's replaceable inertial transition.
    generation: u32 = 0,
    sequence: u64 = 0,

    pub fn lessThan(_: void, lhs: Event, rhs: Event) std.math.Order {
        const time_order = std.math.order(lhs.timestamp, rhs.timestamp);
        if (time_order != .eq) return time_order;
        return std.math.order(lhs.sequence, rhs.sequence);
    }
};

const StagedEvent = struct {
    event: Event,
    old_state: BitVecState,
    accepted: bool = true,
    next_accepted: bool = true,
    validation_queued: bool = false,
};

fn isInertial(component: *const Component) bool {
    return switch (component.kind) {
        .not_gate, .and_gate => true,
        else => false,
    };
}

fn calculateInertialState(circuit: *const Circuit, component: *const Component) BitVecState {
    const width = component.state_handle.tier;
    return switch (component.kind) {
        .not_gate => |gate| calculateDominantState(circuit, gate.inputs, width).flip(),
        .and_gate => |gate| calculateDominantState(circuit, gate.inputs_a, width)
            .bitAnd(calculateDominantState(circuit, gate.inputs_b, width)),
        else => unreachable,
    };
}

pub const ComponentType = enum { input_pin_gate, not_gate, led, and_gate, wire, output_pin, slice, concat, memory };

pub const MemoryMode = enum { rom, ram };

/// Cell planes of a memory, one u64 per word, length `1 << addr_width`.
/// Allocated by `Circuit.createComponent` only — callers leave the slices
/// empty. Canonical form mirrors `Pool.write`: `values[i] & ~defined[i] == 0`
/// and no bit at or above the data width; all-zero planes mean every cell
/// is undefined (unloaded or unwritten).
pub const MemCells = struct {
    addr_width: u8,
    values: []u64 = &.{},
    defined: []u64 = &.{},

    pub fn wordCount(self: MemCells) usize {
        return @as(usize, 1) << @intCast(self.addr_width);
    }
};

pub const MemoryError = error{ NotAMemory, AddressOutOfRange, BufferTooSmall, InvalidAddrWidth };

/// The payload of a memory component, boxed so that `Component.Kind` (a
/// union sized by its largest member) does not grow for every gate and
/// wire in a circuit: an inline payload cost +56 bytes per component
/// corpus-wide on the engine bench. Created through `memoryKind`, freed by
/// `Component.deinit`. Cells live here (never in the pool); the pool slot
/// holds the asynchronously read word on `out`. One driver per port, like
/// `slice.from`; `din`/`we`/`clk` stay null on a rom because `connect`
/// refuses to set them.
pub const MemoryState = struct {
    mode: MemoryMode,
    cells: MemCells,
    addr: ?*Component = null,
    din: ?*Component = null,
    we: ?*Component = null,
    clk: ?*Component = null,
    /// Last committed clk state, stored before acting on it. The initial
    /// undefined means the first defined-high clk is not an edge.
    prev_clk: BitVecState = BitVecState.undefined_(1),
};

/// Builds the `Kind` for a memory component. The planes are allocated by
/// `Circuit.createComponent`, which also validates `addr_width`; a kind
/// that never reaches `createComponent` leaks its box (the engine is
/// arena-backed, so this only matters to tests that stop early).
pub fn memoryKind(mode: MemoryMode, addr_width: u8) !Component.Kind {
    const state = try memory.allocator.create(MemoryState);
    state.* = .{ .mode = mode, .cells = .{ .addr_width = addr_width } };
    return .{ .memory = state };
}

pub const ComponentPortReference = struct { *Component, []const u8 };

pub const Component = struct {
    id: u32,
    kind: Kind,
    /// Opaque handle into a width-tiered pool owned by `Circuit`. The
    /// pool is the source of truth for wire state; reads and writes go
    /// through `Circuit.readState` / `Circuit.writeState`. Populated by
    /// `Circuit.createComponent` immediately after `Component.init`
    /// returns. The default's `slot = maxInt(u32)` is a sentinel: reads
    /// against it trap with an out-of-bounds panic in `Pool.read`, which
    /// catches "constructed a Component without going through Circuit".
    state_handle: PoolHandle = .{ .tier = 0, .slot = std.math.maxInt(u32) },
    /// Flat list of downstream components. Every component kind has exactly
    /// one output port (`"out"`), so the per-port map collapses to a single
    /// slice. Phase 2 of propagate walks this list directly.
    outputs: std.ArrayList(*Component) = .{},
    /// Logical gates keep one replaceable pending output transaction. A zero
    /// generation means inactive; width comes from state_handle.tier.
    pending_value: u64 = 0,
    pending_defined: u64 = 0,
    pending_generation: u32 = 0,
    /// Every other kind delays its output without filtering it, so several
    /// output events can be queued at once. This counts them; while it is
    /// not zero, `pending_value`/`pending_defined` hold the last one queued,
    /// the state the component will end on.
    transport_in_flight: u32 = 0,
    /// Set on an input pin that `Circuit.foldBoundaryPins` folded into its
    /// driver: the pin shares the driver's state slot, sits in no component's
    /// `outputs`, and is never evaluated or scheduled again.
    folded: bool = false,

    const Kind = union(ComponentType) {
        input_pin_gate: struct { inputs: std.ArrayList(*Component) = .{} },
        not_gate: struct { inputs: std.ArrayList(*Component) = .{} },
        led: struct { inputs: std.ArrayList(*Component) = .{} },
        /// AND is the only kind with two distinct input ports; everything
        /// else uses a single `inputs` field.
        and_gate: struct {
            inputs_a: std.ArrayList(*Component) = .{},
            inputs_b: std.ArrayList(*Component) = .{},
        },
        wire: struct { inputs: std.ArrayList(*Component) = .{} },
        output_pin: struct { inputs: std.ArrayList(*Component) = .{} },
        /// Single-input pass-through that extracts bits `[lo..hi)` from
        /// `from`'s state. Output width equals `hi - lo`; the engine
        /// allocates the slice's state slot in tier (hi - lo). `from` is
        /// populated by `Circuit.connect` once the source is wired in.
        slice: struct { from: ?*Component = null, lo: u8 = 0, hi: u8 = 0 },
        /// N-input bit concatenation. `operands[i]`'s state contributes
        /// bits `[prefix..prefix + operands[i].width)` of the output,
        /// where `prefix` is the running sum of preceding operand widths.
        /// Wired through `Circuit.connect` with `to_port = "operand_<i>"`;
        /// the engine ensures the slot is set at the right index.
        concat: struct { operands: std.ArrayList(*Component) = .{} },
        /// Native memory: one engine kind carrying a `mode`, while the wire
        /// format keeps two kinds (rom=8, ram=9). Boxed — see `MemoryState`.
        memory: *MemoryState,
    };

    pub fn init(id: u32, kind: Kind) !*Component {
        const self = try memory.allocator.create(Component);
        self.* = .{ .id = id, .kind = kind, .outputs = .{} };
        return self;
    }

    pub fn deinit(self: *Component) void {
        self.outputs.deinit(memory.allocator);
        switch (self.kind) {
            .and_gate => |*g| {
                g.inputs_a.deinit(memory.allocator);
                g.inputs_b.deinit(memory.allocator);
            },
            .not_gate => |*g| g.inputs.deinit(memory.allocator),
            .led => |*g| g.inputs.deinit(memory.allocator),
            .wire => |*g| g.inputs.deinit(memory.allocator),
            .output_pin => |*g| g.inputs.deinit(memory.allocator),
            .input_pin_gate => |*g| g.inputs.deinit(memory.allocator),
            .slice => {},
            .concat => |*c| c.operands.deinit(memory.allocator),
            .memory => |m| {
                memory.allocator.free(m.cells.values);
                memory.allocator.free(m.cells.defined);
                memory.allocator.destroy(m);
            },
        }
        memory.allocator.destroy(self);
    }

    pub fn port(self: *Component, portName: []const u8) ComponentPortReference {
        return .{ self, portName };
    }
};

const EventQueue = struct {
    heap: std.PriorityQueue(Event, void, Event.lessThan),
    next_sequence: u64 = 0,

    pub fn init() EventQueue {
        return .{ .heap = std.PriorityQueue(Event, void, Event.lessThan).init(memory.allocator, {}) };
    }

    pub fn deinit(self: *EventQueue) void {
        self.heap.deinit();
    }

    pub fn add(self: *EventQueue, event: Event) !void {
        var sequenced = event;
        sequenced.sequence = self.next_sequence;
        self.next_sequence +%= 1;
        try self.heap.add(sequenced);
    }

    pub fn pop(self: *EventQueue) ?Event {
        return self.heap.removeOrNull();
    }

    pub fn peek(self: *EventQueue) ?Event {
        return self.heap.peek();
    }
};

/// Opaque handle into a width-tiered state pool. Components carry one of
/// these instead of an inline `output_state` field; `Circuit.readState` and
/// `Circuit.writeState` dispatch on `tier` exactly once to land in the
/// right pool's storage. Width is recovered from the pool, not stored on
/// the handle.
pub const PoolHandle = struct {
    tier: u8,
    slot: u32,
};

/// Maps a width to the index of the pool that owns it. Convention: tier
/// number equals width number, so `Circuit.tiers[width]` is the canonical
/// pool lookup. Tier 0 is reserved/unused; legal widths are 1..=MAX_WIDTH.
fn tierIndexForWidth(width: u8) u8 {
    std.debug.assert(width >= 1 and width <= MAX_WIDTH);
    return width;
}

/// Width-tiered Structure-of-Arrays pool for wire state. The storage layout
/// switches on `width`:
///
/// * **width = 1**: bit-packed, 64 slots per `u64` word across two parallel
///   buffers (one for value bits, one for defined bits). Growth appends one
///   `u64` to each buffer every 64 slots.
/// * **widths 2..=64**: one `u64` per slot in each buffer. Reads return the
///   slot's full `u64` directly; writes mask to `widthMask(width)` so
///   out-of-width payload bits stay zero, and undefined bits are
///   canonicalized to value=0 to preserve the invariant `BitVecState.equals`
///   relies on.
///
/// The two buffers grow together; `allocateSlot` is the only growth site
/// and always appends to both, so length-mismatch is structurally impossible
/// regardless of width.
pub const Pool = struct {
    width: u8,
    next_slot: u32 = 0,
    values: std.ArrayList(u64) = .{},
    defined: std.ArrayList(u64) = .{},

    pub fn init(width: u8) Pool {
        std.debug.assert(width >= 1 and width <= MAX_WIDTH);
        return .{ .width = width };
    }

    pub fn deinit(self: *Pool) void {
        self.values.deinit(memory.allocator);
        self.defined.deinit(memory.allocator);
    }

    pub fn allocateSlot(self: *Pool) !u32 {
        const slot = self.next_slot;
        // Width=1 packs 64 slots per word; wider widths use one slot per word.
        const slots_per_word: u32 = if (self.width == 1) 64 else 1;
        const word_idx: usize = @intCast(slot / slots_per_word);
        if (word_idx >= self.values.items.len) {
            try self.values.append(memory.allocator, 0);
            try self.defined.append(memory.allocator, 0);
        }
        self.next_slot += 1;
        return slot;
    }

    pub fn read(self: *const Pool, slot: u32) BitVecState {
        if (self.width == 1) {
            const word_idx: usize = @intCast(slot / 64);
            const bit_idx: u6 = @intCast(slot % 64);
            const v: u64 = (self.values.items[word_idx] >> bit_idx) & 1;
            const d: u64 = (self.defined.items[word_idx] >> bit_idx) & 1;
            return .{ .value = v, .defined = d, .width = 1 };
        }
        const idx: usize = @intCast(slot);
        return .{
            .value = self.values.items[idx],
            .defined = self.defined.items[idx],
            .width = self.width,
        };
    }

    pub fn write(self: *Pool, slot: u32, state: BitVecState) void {
        std.debug.assert(state.width == self.width);
        if (self.width == 1) {
            const word_idx: usize = @intCast(slot / 64);
            const bit_idx: u6 = @intCast(slot % 64);
            const mask: u64 = @as(u64, 1) << bit_idx;
            if ((state.defined & 1) != 0) {
                self.defined.items[word_idx] |= mask;
                if ((state.value & 1) != 0) {
                    self.values.items[word_idx] |= mask;
                } else {
                    self.values.items[word_idx] &= ~mask;
                }
            } else {
                // Undefined: clear both bits so reads canonicalize to value=0
                // (matters for `BitVecState.equals`, which only masks `value`
                // by `defined` and so could otherwise carry stale payload).
                self.defined.items[word_idx] &= ~mask;
                self.values.items[word_idx] &= ~mask;
            }
            return;
        }
        // Widths 2..=64: one u64 per slot. Mask to `widthMask` so out-of-width
        // payload stays zero. `value & defined` implicitly canonicalizes
        // undefined bits to value=0 (any "1" outside the defined mask is
        // cleared), keeping reads consistent with the equals() invariant.
        const idx: usize = @intCast(slot);
        const m = widthMask(self.width);
        self.values.items[idx] = state.value & state.defined & m;
        self.defined.items[idx] = state.defined & m;
    }
};

pub const Circuit = struct {
    /// Deterministic cap over event pops, inertial validation, and recalculation.
    /// This is a safety budget, not a proof of oscillation or a wall-clock limit.
    pub const MAX_SETTLE_WORK: usize = 1_000_000;
    /// A budget failure invalidates this runtime until rebuilt/reset.
    settle_failed: bool = false,
    nodes: std.ArrayList(*Component),
    event_queue: EventQueue,
    next_id: u32 = 0,
    current_time: Timestamp = 0,
    listener: ?*const fn (component: *Component, new_state: BitVecState) void = null,
    /// Scratch buffer reused across `propagate()` calls. Hoisted onto the
    /// circuit so the first append in each propagation doesn't reallocate
    /// from zero capacity; instead the previous run's capacity is retained
    /// (length reset to 0 at the end of each per-timestamp iteration).
    changed_at_step: std.ArrayList(*Component) = .{},
    /// Reused staging buffers for deterministic pre-commit validation.
    staged_at_step: std.ArrayList(StagedEvent) = .{},
    next_generation: u32 = 1,
    /// True while a connection made since the last fold may have given an
    /// input pin a driver. `propagate` and `propagateEvent` fold first.
    fold_pending: bool = false,
    /// Test-only waveform tap: called once for every state change a timestamp
    /// commits, with the time it took effect. Void outside test builds, so a
    /// shipping engine carries neither the field nor the call.
    commit_probe: if (builtin.is_test) ?*const fn (time: Timestamp, component: *const Component, new_state: BitVecState) void else void =
        if (builtin.is_test) null else {},
    /// Width-tiered SoA pool array indexed by tier number (tier N owns
    /// width-N state slots). Tier 0 is reserved/unused; the convention
    /// `tier = width` makes `tiers[handle.tier]` the canonical lookup for
    /// any state. Each tier is allocated lazily by `getOrInitTier` on its
    /// first use, so a single-bit circuit pays for only one Pool rather
    /// than `MAX_WIDTH + 1` of them.
    tiers: [MAX_WIDTH + 1]?Pool = [_]?Pool{null} ** (MAX_WIDTH + 1),
    /// Benchmark counters. Present only when `COLLECT_METRICS` is true so
    /// shipping builds carry zero bytes and zero instructions for the
    /// metrics path. The conditional type is `void` (zero-sized) otherwise,
    /// so `circuit.metrics.foo` outside an `if (COLLECT_METRICS)` block is
    /// a compile error — the compiler enforces the gating for us.
    metrics: if (COLLECT_METRICS) Metrics else void = if (COLLECT_METRICS) Metrics{} else {},

    pub fn init() !Circuit {
        return .{
            .nodes = .{},
            .event_queue = EventQueue.init(),
            .listener = null,
            .changed_at_step = .{},
            .staged_at_step = .{},
            .metrics = if (COLLECT_METRICS) Metrics{} else {},
        };
    }

    pub fn deinit(self: *Circuit) void {
        for (self.nodes.items) |node| {
            node.deinit();
        }
        self.nodes.deinit(memory.allocator);
        self.event_queue.deinit();
        self.changed_at_step.deinit(memory.allocator);
        self.staged_at_step.deinit(memory.allocator);
        for (&self.tiers) |*maybe_pool| {
            if (maybe_pool.* != null) maybe_pool.*.?.deinit();
        }
    }

    /// Returns the pool that owns `width`, allocating it lazily on first
    /// access. Cheap when the pool already exists (one null check); one
    /// `Pool.init` plus an optional store otherwise.
    fn getOrInitTier(self: *Circuit, width: u8) *Pool {
        const tier = tierIndexForWidth(width);
        if (self.tiers[tier] == null) {
            self.tiers[tier] = Pool.init(width);
        }
        return &self.tiers[tier].?;
    }

    /// Allocate a fresh state slot in the pool that owns `width`. Returns
    /// the opaque handle that future `readState`/`writeState` calls use.
    pub fn allocateStateSlot(self: *Circuit, width: u8) !PoolHandle {
        const tier = tierIndexForWidth(width);
        const pool = self.getOrInitTier(width);
        const slot = try pool.allocateSlot();
        return .{ .tier = tier, .slot = slot };
    }

    /// Read the BitVecState at `handle`. Tier dispatch happens exactly once;
    /// everything above this line sees only the value type.
    pub fn readState(self: *const Circuit, handle: PoolHandle) BitVecState {
        if (self.settle_failed) return BitVecState.undefined_(handle.tier);
        return self.tiers[handle.tier].?.read(handle.slot);
    }

    /// Write `state` to the slot at `handle`. The caller is responsible for
    /// the `state.width == pool.width` invariant; debug-mode asserts inside
    /// the pool catch mismatches.
    pub fn writeState(self: *Circuit, handle: PoolHandle, state: BitVecState) void {
        self.tiers[handle.tier].?.write(handle.slot, state);
    }

    pub fn notifyStateChange(self: *Circuit, component: *Component, new_state: BitVecState) void {
        if (self.listener) |listener| {
            listener(component, new_state);
        }
    }

    pub fn createComponent(self: *Circuit, kind: Component.Kind, width: u8) !*Component {
        const new_component = try Component.init(self.next_id, kind);
        errdefer new_component.deinit();
        switch (new_component.kind) {
            .memory => |m| {
                const addr_width = m.cells.addr_width;
                if (addr_width < 1 or addr_width > MAX_ADDR_WIDTH) return error.InvalidAddrWidth;
                // Planes are always allocated here; a caller-supplied slice
                // is a programming error, never a supported path.
                std.debug.assert(m.cells.values.len == 0 and m.cells.defined.len == 0);
                m.cells.values = try memory.allocator.alloc(u64, m.cells.wordCount());
                @memset(m.cells.values, 0);
                m.cells.defined = try memory.allocator.alloc(u64, m.cells.wordCount());
                @memset(m.cells.defined, 0);
            },
            else => {},
        }
        // Allocate the state slot before the component is published to
        // `nodes`, so `deinit` (which never sees an in-flight component)
        // does not have to special-case the half-constructed state.
        new_component.state_handle = try self.allocateStateSlot(width);
        try self.nodes.append(memory.allocator, new_component);
        self.next_id += 1;
        return new_component;
    }

    pub fn connect(self: *Circuit, from: ComponentPortReference, to: ComponentPortReference) !void {
        const fromComponent, _ = from;
        const toComponent, const toPort = to;
        // A folded pin is out of the graph: whatever reads it is fed by the
        // component it folded into.
        if (fromComponent.folded) return self.connect(.{ boundaryDriver(fromComponent).?, OUT_PORT_NAME }, to);
        self.fold_pending = true;

        try fromComponent.outputs.append(memory.allocator, toComponent);

        switch (toComponent.kind) {
            .and_gate => |*g| {
                if (std.mem.eql(u8, toPort, A_PORT_NAME)) {
                    try g.inputs_a.append(memory.allocator, fromComponent);
                } else if (std.mem.eql(u8, toPort, B_PORT_NAME)) {
                    try g.inputs_b.append(memory.allocator, fromComponent);
                } else return error.InvalidInputPort;
            },
            .not_gate => |*g| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                try g.inputs.append(memory.allocator, fromComponent);
            },
            .led => |*g| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                try g.inputs.append(memory.allocator, fromComponent);
            },
            .wire => |*g| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                try g.inputs.append(memory.allocator, fromComponent);
            },
            .output_pin => |*g| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                try g.inputs.append(memory.allocator, fromComponent);
            },
            .input_pin_gate => |*g| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                try g.inputs.append(memory.allocator, fromComponent);
            },
            .slice => |*s| {
                if (!std.mem.eql(u8, toPort, IN_PORT_NAME)) return error.InvalidInputPort;
                s.from = fromComponent;
            },
            .concat => |*c| {
                // Concat operand ports are named `operand_<index>`. The
                // index identifies the slot in the prefix-sum so the
                // evaluator can shift each operand into the right
                // position. The slot is filled in-place; gaps stay null.
                if (!std.mem.startsWith(u8, toPort, "operand_")) return error.InvalidInputPort;
                const idx = std.fmt.parseInt(usize, toPort["operand_".len..], 10) catch return error.InvalidInputPort;
                while (c.operands.items.len <= idx) {
                    try c.operands.append(memory.allocator, fromComponent);
                }
                c.operands.items[idx] = fromComponent;
            },
            .memory => |m| {
                if (std.mem.eql(u8, toPort, ADDR_PORT_NAME)) {
                    m.addr = fromComponent;
                } else if (m.mode == .ram and std.mem.eql(u8, toPort, DIN_PORT_NAME)) {
                    m.din = fromComponent;
                } else if (m.mode == .ram and std.mem.eql(u8, toPort, WE_PORT_NAME)) {
                    m.we = fromComponent;
                } else if (m.mode == .ram and std.mem.eql(u8, toPort, CLK_PORT_NAME)) {
                    m.clk = fromComponent;
                } else return error.InvalidInputPort;
            },
        }
    }

    /// True for an input pin with a driver: a sub-circuit's boundary pin, as
    /// opposed to a root input, which only the host drives.
    pub fn isDrivenPin(component: *const Component) bool {
        return switch (component.kind) {
            .input_pin_gate => |gate| gate.inputs.items.len != 0,
            else => false,
        };
    }

    /// The component a boundary pin relays, or null when the pin cannot be
    /// folded: no driver, several drivers, or a driver of another width.
    fn boundaryDriver(pin: *const Component) ?*Component {
        switch (pin.kind) {
            .input_pin_gate => |gate| {
                if (gate.inputs.items.len != 1) return null;
                const driver = gate.inputs.items[0];
                if (driver.state_handle.tier != pin.state_handle.tier) return null;
                return driver;
            },
            else => return null,
        }
    }

    /// Takes every sub-circuit input pin out of the simulation graph. A
    /// boundary pin names a signal; it is not a circuit element, so the same
    /// gates must settle at the same times whether they are written inline or
    /// wrapped in a module. Each pin with exactly one driver of its own width
    /// comes to share that driver's state slot, and its consumers move into
    /// the driver's `outputs` at the pin's position. The pin keeps its id and
    /// reads as its driver does, with no event and no delay of its own.
    ///
    /// A chain of pins (a module inside a module) folds from the outside in,
    /// so every pin of the chain lands on the one real driver. Pins that
    /// drive one another in a ring have no driver to land on: they are left
    /// as they are, each a delayed relay, so the ring can never spin at one
    /// timestamp.
    fn foldBoundaryPins(self: *Circuit) !void {
        self.fold_pending = false;
        for (self.nodes.items) |pin| {
            if (pin.folded) continue;
            var driver = boundaryDriver(pin) orelse continue;
            // Walk to the head of the chain. Each hop is one of `nodes`, so a
            // walk longer than that has entered a ring.
            var hops: usize = 0;
            var ring = false;
            while (!driver.folded) {
                const next = boundaryDriver(driver) orelse break;
                hops += 1;
                if (next == pin or hops > self.nodes.items.len) {
                    ring = true;
                    break;
                }
                driver = next;
            }
            if (ring) continue;
            try self.foldChain(pin);
        }
    }

    /// Folds `pin` after folding the pin that drives it, if one does.
    fn foldChain(self: *Circuit, pin: *Component) !void {
        const driver = boundaryDriver(pin).?;
        if (!driver.folded and boundaryDriver(driver) != null) try self.foldChain(driver);
        // A folded driver already shares the head's slot and has handed its
        // consumers on; `pin` is one of them, so it sits in the head's list.
        var head = driver;
        while (head.folded) head = boundaryDriver(head).?;

        const at = std.mem.indexOfScalar(*Component, head.outputs.items, pin) orelse return;
        try head.outputs.replaceRange(memory.allocator, at, 1, pin.outputs.items);
        pin.outputs.clearRetainingCapacity();
        pin.state_handle = head.state_handle;
        pin.folded = true;
    }

    pub fn propagate(self: *Circuit) !void {
        if (self.settle_failed) return error.NoSettle;
        if (self.fold_pending) try self.foldBoundaryPins();
        var remaining: usize = MAX_SETTLE_WORK;
        // No partially processed timestamp or queued oscillation survives failure.
        errdefer {
            self.event_queue.heap.clearRetainingCapacity();
            self.clearStepScratch();
            for (self.nodes.items) |component| {
                component.pending_generation = 0;
                component.transport_in_flight = 0;
            }
        }
        // Two-phase processing per timestamp: first commit ALL state changes
        // at time T, then walk every changed component's outputs to schedule
        // downstream events. Without this batching, a downstream gate's
        // recalculateAndReschedule could read partially-updated upstream
        // state when multiple upstream events fire at the same timestamp,
        // computing an intermediate value that then gets dedup'd by the
        // "if state == new_state, continue" check, leaving the gate stuck
        // at the wrong final value. Manifests in deep-fanout circuits where
        // a single control bit drives many parallel gates whose outputs
        // converge into a serial carry chain (e.g. 4-bit ALU with shared
        // nx/ny normalization).

        while (self.event_queue.peek()) |first| {
            const step_time = first.timestamp;
            self.current_time = step_time;

            // Phase 1: stage live candidates in deterministic sequence order.
            // Gate candidates are projected into the pool, then resolved in
            // simultaneous rounds when their post-T inputs no longer support
            // the queued target. This is inclusive inertial delay: an input
            // correction arriving exactly at the deadline cancels the pulse.
            while (self.event_queue.peek()) |next_event| {
                if (next_event.timestamp != step_time) break;
                try self.consumeSettleWork(&remaining);
                const event = self.event_queue.pop().?;
                if (COLLECT_METRICS) self.metrics.events_popped += 1;
                const component = event.component;

                if (event.generation != 0) {
                    if (component.pending_generation != event.generation or
                        component.pending_value != event.new_state.value or
                        component.pending_defined != event.new_state.defined) continue;
                    component.pending_generation = 0;
                } else if (component.transport_in_flight != 0) {
                    component.transport_in_flight -= 1;
                }

                try self.staged_at_step.append(memory.allocator, .{
                    .event = event,
                    .old_state = BitVecState.undefined_(component.state_handle.tier),
                });
            }

            var inertial_count: usize = 0;
            for (self.staged_at_step.items) |staged| {
                if (staged.event.generation != 0) {
                    inertial_count += 1;
                }
            }
            // One half holds the current validation wave and one half holds
            // its deduplicated successor. Reserve before projecting states so
            // validation itself cannot fail with speculative state installed.
            try self.changed_at_step.ensureTotalCapacity(
                memory.allocator,
                @max(self.staged_at_step.items.len, inertial_count * 2),
            );

            for (self.staged_at_step.items) |*staged| {
                staged.old_state = self.readState(staged.event.component.state_handle);
                if (!staged.old_state.equals(staged.event.new_state))
                    self.writeState(staged.event.component.state_handle, staged.event.new_state);
            }

            for (self.staged_at_step.items, 0..) |*staged, index| {
                if (staged.event.generation == 0) continue;
                staged.event.component.pending_generation = STAGED_INERTIAL_FLAG | @as(u32, @intCast(index + 1));
                staged.validation_queued = true;
                try self.changed_at_step.append(memory.allocator, staged.event.component);
            }

            while (self.changed_at_step.items.len != 0) {
                const wave_end = self.changed_at_step.items.len;
                for (self.changed_at_step.items[0..wave_end]) |component| {
                    const index = (component.pending_generation & ~STAGED_INERTIAL_FLAG) - 1;
                    const staged = &self.staged_at_step.items[index];
                    staged.validation_queued = false;
                    try self.consumeSettleWork(&remaining);
                    const expected = calculateInertialState(self, staged.event.component);
                    staged.next_accepted = expected.equals(staged.event.new_state);
                }

                var validation_index: usize = 0;
                while (validation_index < wave_end) : (validation_index += 1) {
                    const component = self.changed_at_step.items[validation_index];
                    const index = (component.pending_generation & ~STAGED_INERTIAL_FLAG) - 1;
                    const staged = &self.staged_at_step.items[index];
                    if (staged.next_accepted == staged.accepted) continue;
                    staged.accepted = staged.next_accepted;
                    self.writeState(
                        staged.event.component.state_handle,
                        if (staged.accepted) staged.event.new_state else staged.old_state,
                    );
                    for (staged.event.component.outputs.items) |downstream| {
                        if ((downstream.pending_generation & STAGED_INERTIAL_FLAG) == 0) continue;
                        const downstream_index = (downstream.pending_generation & ~STAGED_INERTIAL_FLAG) - 1;
                        const downstream_staged = &self.staged_at_step.items[downstream_index];
                        if (downstream_staged.validation_queued) continue;
                        downstream_staged.validation_queued = true;
                        try self.changed_at_step.append(memory.allocator, downstream);
                    }
                }
                const next_wave_len = self.changed_at_step.items.len - wave_end;
                std.mem.copyForwards(
                    *Component,
                    self.changed_at_step.items[0..next_wave_len],
                    self.changed_at_step.items[wave_end..],
                );
                self.changed_at_step.items.len = next_wave_len;
            }
            for (self.staged_at_step.items) |staged| {
                if ((staged.event.component.pending_generation & STAGED_INERTIAL_FLAG) != 0) {
                    staged.event.component.pending_generation = 0;
                }
            }
            for (self.staged_at_step.items) |staged| {
                if (!staged.accepted or staged.old_state.equals(staged.event.new_state)) continue;
                if (COLLECT_METRICS) self.metrics.events_committed += 1;
                if (builtin.is_test) {
                    if (self.commit_probe) |probe| probe(self.current_time, staged.event.component, staged.event.new_state);
                }
                if (comptime log.enabled(.info)) {
                    log.info("[Time: {d}] Updating component id={d} to {s}", .{ self.current_time, staged.event.component.id, staged.event.new_state.tagName() });
                }
                try self.changed_at_step.append(memory.allocator, staged.event.component);
            }

            // Phase 2: with all state at this timestamp committed, walk
            // outputs of every changed component. Now downstream recalcs
            // see consistent upstream state.
            for (self.changed_at_step.items) |component| {
                for (component.outputs.items) |output| {
                    try self.consumeSettleWork(&remaining);
                    if (comptime log.enabled(.info)) {
                        log.info("  -> Notifying downstream component id={d}", .{output.id});
                    }
                    if (COLLECT_METRICS) self.metrics.recalcs += 1;
                    try recalculateAndReschedule(self, output, &self.event_queue, self.current_time);

                    self.notifyStateChange(output, self.readState(output.state_handle));
                }
            }

            // Re-evaluate final rejected targets against the committed batch;
            // if a different transition is now needed, normal pending dedup
            // prevents duplicates.
            for (self.staged_at_step.items) |staged| {
                if (staged.accepted) continue;
                try self.consumeSettleWork(&remaining);
                if (COLLECT_METRICS) self.metrics.recalcs += 1;
                try recalculateAndReschedule(self, staged.event.component, &self.event_queue, self.current_time);
            }
            self.clearStepScratch();

            // Sample queue depth after Phase 2. This IS the iteration's true
            // peak: Phase 1 only pops (queue monotonically shrinks), Phase 2
            // only adds (queue monotonically grows), so end-of-Phase-2 is
            // always the per-iteration maximum. Also equals the next
            // iteration's start-of-iteration depth (nothing happens between
            // iterations), so a second sample there would be redundant.
            if (COLLECT_METRICS) {
                const depth: u64 = @intCast(self.event_queue.heap.items.len);
                if (depth > self.metrics.peak_queue) self.metrics.peak_queue = depth;
            }
        }

        if (COLLECT_METRICS) self.metrics.final_time = self.current_time;
    }

    fn clearStepScratch(self: *Circuit) void {
        for (self.staged_at_step.items) |staged| {
            if ((staged.event.component.pending_generation & STAGED_INERTIAL_FLAG) != 0) {
                staged.event.component.pending_generation = 0;
            }
        }
        self.staged_at_step.clearRetainingCapacity();
        self.changed_at_step.clearRetainingCapacity();
    }

    fn scheduleInertial(self: *Circuit, component: *Component, target: BitVecState, current_time: Timestamp) !void {
        const current = self.readState(component.state_handle);
        if (current.equals(target)) {
            component.pending_generation = 0;
            return;
        }
        if (component.pending_generation != 0 and
            component.pending_value == target.value and component.pending_defined == target.defined) return;

        const generation = self.next_generation;
        self.next_generation +%= 1;
        if (self.next_generation == 0 or self.next_generation >= STAGED_INERTIAL_FLAG) self.next_generation = 1;
        const deadline = current_time + PROPAGATION_DELAY;
        component.pending_generation = generation;
        component.pending_value = target.value;
        component.pending_defined = target.defined;
        errdefer component.pending_generation = 0;
        try self.event_queue.add(.{
            .timestamp = deadline,
            .component = component,
            .new_state = target,
            .generation = generation,
        });
    }

    fn consumeSettleWork(self: *Circuit, remaining: *usize) error{NoSettle}!void {
        if (remaining.* == 0) {
            self.settle_failed = true;
            return error.NoSettle;
        }
        remaining.* -= 1;
    }

    pub fn propagateEvent(self: *Circuit, component: *Component, new_state: BitVecState) !void {
        if (self.settle_failed) return error.NoSettle;
        // A pin with a driver is not the host's to set: folded, it shares its
        // driver's slot, and a write would overwrite the driver's own output.
        if (isDrivenPin(component)) return error.DrivenPin;
        if (self.fold_pending) try self.foldBoundaryPins();
        // Short-circuit no-op events: when the caller drives a component to
        // its current state, the event would just be popped and skipped at
        // Phase 1 (the `BitVecState.equals` dedup inside propagate), wasting
        // a queue insertion plus a pop. Skip the enqueue, but still advance
        // `current_time` by the propagation delay so the timing model, and
        // the `final_time` counter, match what the original behavior would
        // have produced.
        //
        // Dominates the pop-inefficiency picture on the truth-table corpus:
        // the bench's driver unconditionally writes every input pin on every
        // vector, so for fixtures like and_6bit ~71% of pops used to be
        // no-ops where the requested state already matched. With this short-
        // circuit, the only events that enter the queue from the outside
        // are the ones that genuinely change state; pop efficiency lifts
        // toward 100% across the corpus.
        if (self.readState(component.state_handle).equals(new_state)) {
            self.current_time += PROPAGATION_DELAY;
            if (COLLECT_METRICS) self.metrics.final_time = self.current_time;
            return;
        }

        try self.event_queue.add(.{
            .timestamp = self.current_time + PROPAGATION_DELAY,
            .component = component,
            .new_state = new_state,
        });

        try self.propagate();
    }

    // ------------------------------------------------------------------
    // Host memory hooks. Called between drives, when the event queue is
    // empty (true after every propagateEvent/propagate return). Each
    // mutator ends in memoryRefresh so `out` follows the cells; the
    // planes are reached only through these and memoryCells.
    // ------------------------------------------------------------------

    fn memoryPayload(comp: *Component) MemoryError!*MemoryState {
        return switch (comp.kind) {
            .memory => |m| m,
            else => error.NotAMemory,
        };
    }

    /// Re-present `out` after the cells changed. Guarded by the same
    /// predicate as Phase 1's dedup: an unconditional propagateEvent would
    /// advance current_time even when nothing changed (its short-circuit),
    /// and a looser compare would enqueue an event that propagate() dedups
    /// only after current_time was already moved.
    fn memoryRefresh(self: *Circuit, comp: *Component) !void {
        std.debug.assert(self.event_queue.peek() == null);
        const next = memoryReadOut(self, comp);
        if (!self.readState(comp.state_handle).equals(next)) try self.propagateEvent(comp, next);
    }

    /// Write one word, canonicalised to the data width like Pool.write.
    pub fn memoryWriteWord(self: *Circuit, comp: *Component, addr: usize, state: BitVecState) !void {
        if (self.settle_failed) return error.NoSettle;
        const m = try memoryPayload(comp);
        if (addr >= m.cells.wordCount()) return error.AddressOutOfRange;
        const mask = widthMask(comp.state_handle.tier);
        m.cells.defined[addr] = state.defined & mask;
        m.cells.values[addr] = state.value & state.defined & mask;
        try self.memoryRefresh(comp);
    }

    /// Every cell becomes undefined.
    pub fn memoryClear(self: *Circuit, comp: *Component) !void {
        if (self.settle_failed) return error.NoSettle;
        const m = try memoryPayload(comp);
        @memset(m.cells.values, 0);
        @memset(m.cells.defined, 0);
        try self.memoryRefresh(comp);
    }

    /// Replace every cell from a raw image (see memimage). A rejected image
    /// leaves the cells and `out` untouched. Returns the words loaded.
    pub fn memoryLoadImage(self: *Circuit, comp: *Component, bytes: []const u8) !usize {
        if (self.settle_failed) return error.NoSettle;
        const m = try memoryPayload(comp);
        const words = try memimage.decode(bytes, comp.state_handle.tier, m.cells.addr_width, m.cells.values, m.cells.defined);
        try self.memoryRefresh(comp);
        return words;
    }

    /// Export every cell as a raw image (`value & defined`). `buf` must hold
    /// a full image; returns the bytes written.
    pub fn memoryStoreImage(self: *const Circuit, comp: *const Component, buf: []u8) MemoryError!usize {
        _ = self;
        const m = switch (comp.kind) {
            .memory => |m| m,
            else => return error.NotAMemory,
        };
        const width = comp.state_handle.tier;
        if (buf.len < memimage.maxImageSize(width, m.cells.addr_width)) return error.BufferTooSmall;
        return memimage.encode(m.cells.values, m.cells.defined, width, buf);
    }

    pub fn printState(self: *Circuit) void {
        for (self.nodes.items) |node| {
            const s = self.readState(node.state_handle);
            log.info("Component id={d} type={s} state={s}", .{ node.id, @tagName(node.kind), s.tagName() });
        }
    }

    pub fn encodeState(self: *Circuit) ![]u8 {
        var buffer = try std.ArrayList(u8).initCapacity(memory.allocator, 0);
        defer buffer.deinit(memory.allocator);

        const len_u32: u8 = @intCast(self.nodes.items.len);
        try buffer.appendSlice(memory.allocator, std.mem.asBytes(&len_u32));

        for (self.nodes.items) |node| {
            const state = self.readState(node.state_handle);
            const encoded_state = try transport.encodeState(node, state).encode(memory.allocator);
            defer memory.allocator.free(encoded_state);

            try buffer.appendSlice(memory.allocator, encoded_state);
        }

        return buffer.toOwnedSlice(memory.allocator);
    }
};

test "output_pin kind exists and constructs" {
    comptime {
        const kind: Component.Kind = .{ .output_pin = .{} };
        _ = kind;
    }
}

test "output_pin: passes input through" {
    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const output_pin = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), output_pin.port(OUTPUT_PIN_IN_PORT_NAME));

        try circuit.propagateEvent(input, BitVecState.low(1));

        try std.testing.expect(circuit.readState(output_pin.state_handle).equals(BitVecState.low(1)));
        try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY), circuit.current_time);
    }

    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const output_pin = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), output_pin.port(OUTPUT_PIN_IN_PORT_NAME));

        try circuit.propagateEvent(input, BitVecState.high(1));

        try std.testing.expect(circuit.readState(output_pin.state_handle).equals(BitVecState.high(1)));
        try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY), circuit.current_time);
    }

    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const output_pin = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), output_pin.port(OUTPUT_PIN_IN_PORT_NAME));

        try circuit.propagateEvent(input, BitVecState.undefined_(1));

        try std.testing.expect(circuit.readState(output_pin.state_handle).equals(BitVecState.undefined_(1)));
        try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY), circuit.current_time);
    }

    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const output_pin = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), output_pin.port(OUTPUT_PIN_IN_PORT_NAME));

        try circuit.propagateEvent(input, BitVecState.low(1));
        try std.testing.expect(circuit.readState(output_pin.state_handle).equals(BitVecState.low(1)));

        try circuit.propagateEvent(input, BitVecState.high(1));

        try std.testing.expect(circuit.readState(output_pin.state_handle).equals(BitVecState.high(1)));
        try std.testing.expectEqual(@as(Timestamp, (PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY) * 2), circuit.current_time);
    }

    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const output_pin_1 = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        const output_pin_2 = try circuit.createComponent(.{ .output_pin = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), output_pin_1.port(OUTPUT_PIN_IN_PORT_NAME));
        try circuit.connect(output_pin_1.port(OUTPUT_PIN_OUT_PORT_NAME), output_pin_2.port(OUTPUT_PIN_IN_PORT_NAME));

        try circuit.propagateEvent(input, BitVecState.high(1));

        try std.testing.expect(circuit.readState(output_pin_1.state_handle).equals(BitVecState.high(1)));
        try std.testing.expect(circuit.readState(output_pin_2.state_handle).equals(BitVecState.high(1)));
        try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY + (WIRE_PROPAGATION_DELAY * 2)), circuit.current_time);
    }

    {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const upstream = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const downstream = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        try circuit.connect(upstream.port(OUT_PORT_NAME), downstream.port(IN_PORT_NAME));

        try circuit.propagateEvent(upstream, BitVecState.low(1));
        try std.testing.expect(circuit.readState(downstream.state_handle).equals(BitVecState.low(1)));

        try circuit.propagateEvent(upstream, BitVecState.high(1));
        try std.testing.expect(circuit.readState(downstream.state_handle).equals(BitVecState.high(1)));
    }
}

test "led: registers out port and drives downstream output_pin" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const led = try circuit.createComponent(.{ .led = .{} }, 1);
    const output_pin = try circuit.createComponent(.{ .output_pin = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), led.port(IN_PORT_NAME));
    try circuit.connect(led.port(OUT_PORT_NAME), output_pin.port(OUTPUT_PIN_IN_PORT_NAME));

    try circuit.propagateEvent(input, BitVecState.low(1));
    try std.testing.expect(circuit.readState(led.state_handle).equals(BitVecState.low(1)));

    try circuit.propagateEvent(input, BitVecState.high(1));
    try std.testing.expect(circuit.readState(led.state_handle).equals(BitVecState.high(1)));
}

// ============================================================================
// BitVecState / Pool unit tests. Exercise the value-type equality / flip
// rules and the tier-1 pool's slot allocator + read/write directly, without
// going through the full engine.
// ============================================================================

test "BitVecState: equality masks undefined value bits" {
    const a: BitVecState = .{ .value = 0xDEAD, .defined = 0, .width = 1 };
    const b: BitVecState = .{ .value = 0xBEEF, .defined = 0, .width = 1 };
    try std.testing.expect(a.equals(b));
    try std.testing.expect(b.equals(a));
}

test "BitVecState: equality distinguishes low / high / undefined" {
    const lo = BitVecState.low(1);
    const hi = BitVecState.high(1);
    const un = BitVecState.undefined_(1);
    try std.testing.expect(!lo.equals(hi));
    try std.testing.expect(!lo.equals(un));
    try std.testing.expect(!hi.equals(un));
    try std.testing.expect(lo.equals(BitVecState.low(1)));
    try std.testing.expect(hi.equals(BitVecState.high(1)));
    try std.testing.expect(un.equals(BitVecState.undefined_(1)));
}

test "BitVecState: equality rejects different widths" {
    const lo1 = BitVecState.low(1);
    const lo2: BitVecState = .{ .value = 0, .defined = 0b11, .width = 2 };
    try std.testing.expect(!lo1.equals(lo2));
}

test "BitVecState: flip preserves undefined, swaps defined" {
    try std.testing.expect(BitVecState.undefined_(1).flip().equals(BitVecState.undefined_(1)));
    try std.testing.expect(BitVecState.low(1).flip().equals(BitVecState.high(1)));
    try std.testing.expect(BitVecState.high(1).flip().equals(BitVecState.low(1)));
}

test "BitVecState: bitAnd width=1 matches the engine's AND predicate" {
    // Mirror the three-branch logic in `recalculateAndReschedule`'s
    // and_gate arm so the new bitwise op is provably equivalent at the
    // width the existing engine actually exercises.
    const refAnd = struct {
        fn pred(a: BitVecState, b: BitVecState) BitVecState {
            if (a.isLow() or b.isLow()) return BitVecState.low(1);
            if (a.isUndefined() or b.isUndefined()) return BitVecState.undefined_(1);
            return BitVecState.high(1);
        }
    };

    const states = [_]BitVecState{ BitVecState.low(1), BitVecState.high(1), BitVecState.undefined_(1) };
    for (states) |a| {
        for (states) |b| {
            try std.testing.expect(a.bitAnd(b).equals(refAnd.pred(a, b)));
        }
    }
}

test "BitVecState: bitOr width=1 truth table" {
    const lo = BitVecState.low(1);
    const hi = BitVecState.high(1);
    const un = BitVecState.undefined_(1);

    try std.testing.expect(lo.bitOr(lo).equals(lo));
    try std.testing.expect(lo.bitOr(hi).equals(hi));
    try std.testing.expect(lo.bitOr(un).equals(un));
    try std.testing.expect(hi.bitOr(lo).equals(hi));
    try std.testing.expect(hi.bitOr(hi).equals(hi));
    try std.testing.expect(hi.bitOr(un).equals(hi));
    try std.testing.expect(un.bitOr(lo).equals(un));
    try std.testing.expect(un.bitOr(hi).equals(hi));
    try std.testing.expect(un.bitOr(un).equals(un));
}

test "BitVecState: bitXor width=1 truth table" {
    const lo = BitVecState.low(1);
    const hi = BitVecState.high(1);
    const un = BitVecState.undefined_(1);

    try std.testing.expect(lo.bitXor(lo).equals(lo));
    try std.testing.expect(lo.bitXor(hi).equals(hi));
    try std.testing.expect(lo.bitXor(un).equals(un));
    try std.testing.expect(hi.bitXor(lo).equals(hi));
    try std.testing.expect(hi.bitXor(hi).equals(lo));
    try std.testing.expect(hi.bitXor(un).equals(un));
    try std.testing.expect(un.bitXor(lo).equals(un));
    try std.testing.expect(un.bitXor(hi).equals(un));
    try std.testing.expect(un.bitXor(un).equals(un));
}

test "BitVecState: bitAnd at widths > 1" {
    // Width 4, all-defined: per-bit AND of arbitrary patterns.
    {
        const a = BitVecState{ .value = 0b1100, .defined = 0b1111, .width = 4 };
        const b = BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 };
        const result = a.bitAnd(b);
        try std.testing.expectEqual(@as(u64, 0b1000), result.value);
        try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
        try std.testing.expectEqual(@as(u8, 4), result.width);
    }

    // Width 4, mixed undefined: a defined-low input forces the result bit
    // to low even when the other input is undefined at that bit.
    //   a (bit 0..3): hi, undef, lo, hi  -> value=0b1001, defined=0b1101
    //   b (bit 0..3): lo, hi,    hi, hi  -> value=0b1110, defined=0b1111
    //   result:       lo, undef, lo, hi  -> value=0b1000, defined=0b1101
    {
        const a = BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 };
        const b = BitVecState{ .value = 0b1110, .defined = 0b1111, .width = 4 };
        const result = a.bitAnd(b);
        try std.testing.expectEqual(@as(u64, 0b1000), result.value);
        try std.testing.expectEqual(@as(u64, 0b1101), result.defined);
    }

    // Width 8, all-defined.
    {
        const a = BitVecState{ .value = 0xF0, .defined = 0xFF, .width = 8 };
        const b = BitVecState{ .value = 0xAA, .defined = 0xFF, .width = 8 };
        const result = a.bitAnd(b);
        try std.testing.expectEqual(@as(u64, 0xA0), result.value);
        try std.testing.expectEqual(@as(u64, 0xFF), result.defined);
    }

    // Width 64, all-defined: full-register pattern.
    {
        const a = BitVecState{ .value = 0xF0F0F0F0F0F0F0F0, .defined = std.math.maxInt(u64), .width = 64 };
        const b = BitVecState{ .value = 0xAAAAAAAAAAAAAAAA, .defined = std.math.maxInt(u64), .width = 64 };
        const result = a.bitAnd(b);
        try std.testing.expectEqual(@as(u64, 0xA0A0A0A0A0A0A0A0), result.value);
        try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.defined);
    }

    // All-undefined remains all-undefined at any width.
    try std.testing.expect(BitVecState.undefined_(4).bitAnd(BitVecState.undefined_(4)).equals(BitVecState.undefined_(4)));
    try std.testing.expect(BitVecState.undefined_(64).bitAnd(BitVecState.undefined_(64)).equals(BitVecState.undefined_(64)));
}

test "BitVecState: bitOr at widths > 1" {
    // Width 4, all-defined: per-bit OR of arbitrary patterns.
    {
        const a = BitVecState{ .value = 0b1100, .defined = 0b1111, .width = 4 };
        const b = BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 };
        const result = a.bitOr(b);
        try std.testing.expectEqual(@as(u64, 0b1110), result.value);
        try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
    }

    // Width 4, mixed undefined: a defined-high input forces the result bit
    // to high even when the other input is undefined at that bit.
    //   a (bit 0..3): hi, undef, lo, hi  -> value=0b1001, defined=0b1101
    //   b (bit 0..3): lo, hi,    hi, lo  -> value=0b0110, defined=0b1111
    //   result:       hi, hi,    hi, hi  -> value=0b1111, defined=0b1111
    {
        const a = BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 };
        const b = BitVecState{ .value = 0b0110, .defined = 0b1111, .width = 4 };
        const result = a.bitOr(b);
        try std.testing.expectEqual(@as(u64, 0b1111), result.value);
        try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
    }

    // Width 8, all-defined: complementary halves OR to all-ones.
    {
        const a = BitVecState{ .value = 0xF0, .defined = 0xFF, .width = 8 };
        const b = BitVecState{ .value = 0x0F, .defined = 0xFF, .width = 8 };
        const result = a.bitOr(b);
        try std.testing.expectEqual(@as(u64, 0xFF), result.value);
        try std.testing.expectEqual(@as(u64, 0xFF), result.defined);
    }

    // Width 64, all-defined.
    {
        const a = BitVecState{ .value = 0xF0F0F0F0F0F0F0F0, .defined = std.math.maxInt(u64), .width = 64 };
        const b = BitVecState{ .value = 0x0F0F0F0F0F0F0F0F, .defined = std.math.maxInt(u64), .width = 64 };
        const result = a.bitOr(b);
        try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.value);
        try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.defined);
    }

    // All-undefined remains all-undefined.
    try std.testing.expect(BitVecState.undefined_(4).bitOr(BitVecState.undefined_(4)).equals(BitVecState.undefined_(4)));
    try std.testing.expect(BitVecState.undefined_(64).bitOr(BitVecState.undefined_(64)).equals(BitVecState.undefined_(64)));
}

test "BitVecState: bitXor at widths > 1" {
    // Width 4, all-defined: per-bit XOR of arbitrary patterns.
    {
        const a = BitVecState{ .value = 0b1100, .defined = 0b1111, .width = 4 };
        const b = BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 };
        const result = a.bitXor(b);
        try std.testing.expectEqual(@as(u64, 0b0110), result.value);
        try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
    }

    // Width 4, mixed undefined: any undefined input bit makes the result
    // bit undefined, regardless of the other operand. The XOR's "defined
    // iff both defined" rule shows up here as defined = a.defined & b.defined.
    //   a (bit 0..3): hi, undef, lo, hi  -> value=0b1001, defined=0b1101
    //   b (bit 0..3): lo, hi,    hi, lo  -> value=0b0110, defined=0b1111
    //   defined = 0b1101 & 0b1111 = 0b1101
    //   value   = (0b1001 ^ 0b0110) & 0b1101 = 0b1111 & 0b1101 = 0b1101
    {
        const a = BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 };
        const b = BitVecState{ .value = 0b0110, .defined = 0b1111, .width = 4 };
        const result = a.bitXor(b);
        try std.testing.expectEqual(@as(u64, 0b1101), result.value);
        try std.testing.expectEqual(@as(u64, 0b1101), result.defined);
    }

    // Width 8, all-defined: all-ones XOR with low nibble flips the low half.
    {
        const a = BitVecState{ .value = 0xFF, .defined = 0xFF, .width = 8 };
        const b = BitVecState{ .value = 0x0F, .defined = 0xFF, .width = 8 };
        const result = a.bitXor(b);
        try std.testing.expectEqual(@as(u64, 0xF0), result.value);
        try std.testing.expectEqual(@as(u64, 0xFF), result.defined);
    }

    // Width 64, all-defined.
    {
        const a = BitVecState{ .value = std.math.maxInt(u64), .defined = std.math.maxInt(u64), .width = 64 };
        const b = BitVecState{ .value = 0x0F0F0F0F0F0F0F0F, .defined = std.math.maxInt(u64), .width = 64 };
        const result = a.bitXor(b);
        try std.testing.expectEqual(@as(u64, 0xF0F0F0F0F0F0F0F0), result.value);
        try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.defined);
    }

    // Any undefined input propagates as undefined.
    {
        const lo4 = BitVecState.low(4);
        const un4 = BitVecState.undefined_(4);
        try std.testing.expect(lo4.bitXor(un4).equals(un4));
        try std.testing.expect(un4.bitXor(lo4).equals(un4));
        try std.testing.expect(un4.bitXor(un4).equals(un4));
    }
}

test "BitVecState: bitwise ops mask out-of-width payload to zero" {
    // The public constructors normally prevent out-of-width payload, but
    // the bitwise ops still apply `widthMask` to result bitmaps so a
    // hand-built value with dirty high bits cannot leak past `width`.
    const dirty_a = BitVecState{ .value = 0xFF, .defined = 0xFF, .width = 4 };
    const dirty_b = BitVecState{ .value = 0xFF, .defined = 0xFF, .width = 4 };
    const high_bits = ~widthMask(4);

    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitAnd(dirty_b).value & high_bits);
    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitAnd(dirty_b).defined & high_bits);
    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitOr(dirty_b).value & high_bits);
    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitOr(dirty_b).defined & high_bits);
    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitXor(dirty_b).value & high_bits);
    try std.testing.expectEqual(@as(u64, 0), dirty_a.bitXor(dirty_b).defined & high_bits);
}

test "BitVecState: transport byte matches enum declaration order" {
    // The WASM API contract uses @intFromEnum(State), which is the State
    // enum's declaration order: undefined=0, low=1, high=2. The new
    // BitVecState encoding must produce the same bytes for width=1 so
    // transport.encodeState stays byte-identical across the refactor.
    try std.testing.expectEqual(@as(u8, 0), BitVecState.undefined_(1).toTransportByte());
    try std.testing.expectEqual(@as(u8, 1), BitVecState.low(1).toTransportByte());
    try std.testing.expectEqual(@as(u8, 2), BitVecState.high(1).toTransportByte());
}

test "BitVecState: fromInt / toInt round-trip mirrors State" {
    try std.testing.expect(BitVecState.fromInt(0, 1).equals(BitVecState.low(1)));
    try std.testing.expect(BitVecState.fromInt(1, 1).equals(BitVecState.high(1)));
    try std.testing.expect(BitVecState.fromInt(2, 1).equals(BitVecState.undefined_(1)));
    try std.testing.expect(BitVecState.fromInt(-1, 1).equals(BitVecState.undefined_(1)));

    // toInt mirrors State.toInt (low=0, high=1, else=2), distinct from the
    // transport byte ordering.
    try std.testing.expectEqual(@as(i32, 0), BitVecState.low(1).toInt());
    try std.testing.expectEqual(@as(i32, 1), BitVecState.high(1).toInt());
    try std.testing.expectEqual(@as(i32, 2), BitVecState.undefined_(1).toInt());
}

test "BitVecState: fromRaw width-1 mirrors low/high/undefined" {
    try std.testing.expect(BitVecState.fromRaw(0, 1, 1).equals(BitVecState.low(1)));
    try std.testing.expect(BitVecState.fromRaw(1, 1, 1).equals(BitVecState.high(1)));
    try std.testing.expect(BitVecState.fromRaw(0, 0, 1).equals(BitVecState.undefined_(1)));
}

test "BitVecState: fromRaw preserves arbitrary patterns within width" {
    const s4 = BitVecState.fromRaw(0b1010, 0b1111, 4);
    try std.testing.expectEqual(@as(u64, 0b1010), s4.value);
    try std.testing.expectEqual(@as(u64, 0b1111), s4.defined);
    try std.testing.expectEqual(@as(u8, 4), s4.width);

    const s8 = BitVecState.fromRaw(0b10101010, 0b11111111, 8);
    try std.testing.expectEqual(@as(u64, 0b10101010), s8.value);
    try std.testing.expectEqual(@as(u64, 0b11111111), s8.defined);

    // Partial-defined: bit positions with defined=0 are tracked as undefined.
    const partial = BitVecState.fromRaw(0b0101, 0b1110, 4);
    try std.testing.expectEqual(@as(u64, 0b0101), partial.value);
    try std.testing.expectEqual(@as(u64, 0b1110), partial.defined);
}

test "BitVecState: fromRaw silently masks bits beyond width" {
    // S9.1 decision: bits set in value or defined beyond `width` are masked,
    // not trapped. Hosts are trusted; out-of-range bits are ignored.
    const masked = BitVecState.fromRaw(0b11111, 0b11111, 4);
    try std.testing.expectEqual(@as(u64, 0b1111), masked.value);
    try std.testing.expectEqual(@as(u64, 0b1111), masked.defined);

    const masked8 = BitVecState.fromRaw(0xFFFFFFFF, 0xFFFFFFFF, 8);
    try std.testing.expectEqual(@as(u64, 0xFF), masked8.value);
    try std.testing.expectEqual(@as(u64, 0xFF), masked8.defined);

    // Width=64 keeps everything.
    const full = BitVecState.fromRaw(0xDEADBEEF_CAFE_BABE, 0xFFFFFFFF_FFFFFFFF, 64);
    try std.testing.expectEqual(@as(u64, 0xDEADBEEF_CAFE_BABE), full.value);
    try std.testing.expectEqual(@as(u64, 0xFFFFFFFF_FFFFFFFF), full.defined);
}

test "Pool: width=1 round-trip" {
    var pool = Pool.init(1);
    defer pool.deinit();

    const a = try pool.allocateSlot();
    const b = try pool.allocateSlot();
    try std.testing.expectEqual(@as(u32, 0), a);
    try std.testing.expectEqual(@as(u32, 1), b);

    try std.testing.expect(pool.read(a).equals(BitVecState.undefined_(1)));
    try std.testing.expect(pool.read(b).equals(BitVecState.undefined_(1)));

    pool.write(a, BitVecState.low(1));
    pool.write(b, BitVecState.high(1));
    try std.testing.expect(pool.read(a).equals(BitVecState.low(1)));
    try std.testing.expect(pool.read(b).equals(BitVecState.high(1)));

    pool.write(a, BitVecState.undefined_(1));
    try std.testing.expect(pool.read(a).equals(BitVecState.undefined_(1)));
    try std.testing.expect(pool.read(b).equals(BitVecState.high(1)));
}

test "Pool: grows across 64-slot boundary, parallel buffers stay in lockstep" {
    var pool = Pool.init(1);
    defer pool.deinit();

    var slots: [130]u32 = undefined;
    for (&slots, 0..) |*s, i| {
        s.* = try pool.allocateSlot();
        try std.testing.expectEqual(@as(u32, @intCast(i)), s.*);
    }

    // Two words allocated for 65+ slots, three for 129+ slots.
    try std.testing.expectEqual(@as(usize, 3), pool.values.items.len);
    try std.testing.expectEqual(@as(usize, 3), pool.defined.items.len);

    // Drive an alternating pattern across the boundary; confirm round-trip.
    for (slots, 0..) |s, i| {
        pool.write(s, if (i % 2 == 0) BitVecState.low(1) else BitVecState.high(1));
    }
    for (slots, 0..) |s, i| {
        const expected = if (i % 2 == 0) BitVecState.low(1) else BitVecState.high(1);
        try std.testing.expect(pool.read(s).equals(expected));
    }
}

test "Pool: undefined writes clear both value and defined bits" {
    var pool = Pool.init(1);
    defer pool.deinit();

    const s = try pool.allocateSlot();
    pool.write(s, BitVecState.high(1));
    try std.testing.expect(pool.read(s).equals(BitVecState.high(1)));

    pool.write(s, BitVecState.undefined_(1));
    const got = pool.read(s);
    try std.testing.expectEqual(@as(u64, 0), got.value);
    try std.testing.expectEqual(@as(u64, 0), got.defined);
    try std.testing.expect(got.equals(BitVecState.undefined_(1)));
}

test "Pool: width 4 round-trip smoke test" {
    // Smallest path through the new width > 1 storage: allocate a slot,
    // observe its initial undefined state, write low / high / undefined,
    // confirm read-back equals each write.
    var pool = Pool.init(4);
    defer pool.deinit();

    const s = try pool.allocateSlot();
    try std.testing.expect(pool.read(s).equals(BitVecState.undefined_(4)));

    pool.write(s, BitVecState.low(4));
    try std.testing.expect(pool.read(s).equals(BitVecState.low(4)));

    pool.write(s, BitVecState.high(4));
    try std.testing.expect(pool.read(s).equals(BitVecState.high(4)));

    pool.write(s, BitVecState.undefined_(4));
    try std.testing.expect(pool.read(s).equals(BitVecState.undefined_(4)));
}

test "Pool: round-trip at widths 4, 8, 64" {
    // Parameterized round-trip: undefined -> low -> high -> undefined for
    // each of the canonical wider widths. `inline for` unrolls so each
    // width sees its own comptime-bound Pool.init call.
    inline for (.{ 4, 8, 64 }) |w| {
        var pool = Pool.init(w);
        defer pool.deinit();

        const s = try pool.allocateSlot();
        try std.testing.expect(pool.read(s).equals(BitVecState.undefined_(w)));

        pool.write(s, BitVecState.low(w));
        try std.testing.expect(pool.read(s).equals(BitVecState.low(w)));

        pool.write(s, BitVecState.high(w));
        try std.testing.expect(pool.read(s).equals(BitVecState.high(w)));

        pool.write(s, BitVecState.undefined_(w));
        try std.testing.expect(pool.read(s).equals(BitVecState.undefined_(w)));
    }
}

test "Pool: width 4 stores mixed defined/undefined patterns" {
    var pool = Pool.init(4);
    defer pool.deinit();

    const s = try pool.allocateSlot();
    // Per-bit (LSB first): hi, undef, lo, hi -> value=0b1001, defined=0b1101
    const mixed = BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 };
    pool.write(s, mixed);

    const got = pool.read(s);
    try std.testing.expectEqual(@as(u64, 0b1001), got.value);
    try std.testing.expectEqual(@as(u64, 0b1101), got.defined);
    try std.testing.expectEqual(@as(u8, 4), got.width);
}

test "Pool: widths > 1 allocate one u64 per slot and isolate writes" {
    var pool = Pool.init(8);
    defer pool.deinit();

    var slots: [10]u32 = undefined;
    for (&slots, 0..) |*s, i| {
        s.* = try pool.allocateSlot();
        try std.testing.expectEqual(@as(u32, @intCast(i)), s.*);
    }

    // Ten slots -> ten u64s in each buffer (one per slot, no packing).
    // At width=1 the same ten slots would share one u64; this confirms
    // the wider storage path is selected.
    try std.testing.expectEqual(@as(usize, 10), pool.values.items.len);
    try std.testing.expectEqual(@as(usize, 10), pool.defined.items.len);

    // Distinct writes to different slots must not interfere.
    for (slots, 0..) |s, i| {
        pool.write(s, BitVecState{ .value = @intCast(i), .defined = 0xFF, .width = 8 });
    }
    for (slots, 0..) |s, i| {
        const got = pool.read(s);
        try std.testing.expectEqual(@as(u64, @intCast(i)), got.value);
        try std.testing.expectEqual(@as(u64, 0xFF), got.defined);
    }
}

test "Pool: widths > 1 write canonicalizes undefined and out-of-width bits" {
    var pool = Pool.init(4);
    defer pool.deinit();

    const s = try pool.allocateSlot();

    // Dirty input: bit 1 is undefined (defined=0) but its value bit is set;
    // bits beyond width 4 are also set in both buffers. Canonical form has
    // undefined positions cleared from value, and bits >= 4 cleared in both.
    //   input    value=0b111011, defined=0b111101, width=4
    //   canonical value=0b001001, defined=0b001101
    const dirty = BitVecState{ .value = 0b111011, .defined = 0b111101, .width = 4 };
    pool.write(s, dirty);

    const got = pool.read(s);
    try std.testing.expectEqual(@as(u64, 0), got.value & ~widthMask(4));
    try std.testing.expectEqual(@as(u64, 0), got.defined & ~widthMask(4));
    try std.testing.expectEqual(@as(u64, 0b1001), got.value);
    try std.testing.expectEqual(@as(u64, 0b1101), got.defined);
}

test "Pool: widths > 1 undefined overwrite clears both buffers" {
    var pool = Pool.init(8);
    defer pool.deinit();

    const s = try pool.allocateSlot();
    pool.write(s, BitVecState.high(8));
    try std.testing.expect(pool.read(s).equals(BitVecState.high(8)));

    pool.write(s, BitVecState.undefined_(8));
    const got = pool.read(s);
    try std.testing.expectEqual(@as(u64, 0), got.value);
    try std.testing.expectEqual(@as(u64, 0), got.defined);
    try std.testing.expect(got.equals(BitVecState.undefined_(8)));
}

test "Circuit: allocateStateSlot returns a tier=width handle and round-trips" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const h1 = try circuit.allocateStateSlot(1);
    const h2 = try circuit.allocateStateSlot(1);
    // Width=1 now lives in tier 1 (the convention `tier = width`); tier 0
    // is reserved/unused.
    try std.testing.expectEqual(@as(u8, 1), h1.tier);
    try std.testing.expectEqual(@as(u32, 0), h1.slot);
    try std.testing.expectEqual(@as(u8, 1), h2.tier);
    try std.testing.expectEqual(@as(u32, 1), h2.slot);

    try std.testing.expect(circuit.readState(h1).equals(BitVecState.undefined_(1)));
    circuit.writeState(h1, BitVecState.high(1));
    circuit.writeState(h2, BitVecState.low(1));
    try std.testing.expect(circuit.readState(h1).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(h2).equals(BitVecState.low(1)));
}

test "Circuit: setPin/getOutput round-trip mirrors paired BigInt exports at multi-bit widths" {
    // Stand-in for the WASM setPin/getOutputValue/getOutputDefined exports.
    // setPin_impl in templates/main.zig builds a BitVecState via fromRaw and
    // calls propagateEvent; getOutputValue_impl / getOutputDefined_impl call
    // readState and return BitVecState.value / .defined as i64. This test
    // exercises that exact path natively at widths 4 and 8 to verify the
    // (value, defined) pair survives the propagation cycle bit-for-bit.
    inline for (.{ 4, 8 }) |w| {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const comp = try circuit.createComponent(.{ .input_pin_gate = .{} }, w);

        // Fully-defined non-trivial pattern.
        const all_defined = BitVecState.fromRaw(0b10101010, widthMask(w), w);
        try circuit.propagateEvent(comp, all_defined);
        try circuit.propagate();
        const read_all = circuit.readState(comp.state_handle);
        try std.testing.expect(read_all.equals(all_defined));

        // Partial-defined pattern: bit 0 undefined, rest defined.
        const partial_mask = widthMask(w) & ~@as(u64, 1);
        const partial = BitVecState.fromRaw(0b01010101, partial_mask, w);
        try circuit.propagateEvent(comp, partial);
        try circuit.propagate();
        const read_partial = circuit.readState(comp.state_handle);
        try std.testing.expectEqual(partial.defined, read_partial.defined);
        // Equality under BitVecState.equals masks value by defined, so bit-0
        // payload differences don't matter — that's the canonical undefined
        // semantics the exports inherit.
        try std.testing.expect(read_partial.equals(partial));
    }
}

test "Circuit: createComponent at widths 4, 8, 64 lands in the matching tier" {
    inline for (.{ 4, 8, 64 }) |w| {
        var circuit = try Circuit.init();
        defer circuit.deinit();

        const comp = try circuit.createComponent(.{ .wire = .{} }, w);
        // Handle's tier equals the requested width under `tier = width`.
        try std.testing.expectEqual(@as(u8, w), comp.state_handle.tier);
        try std.testing.expectEqual(@as(u32, 0), comp.state_handle.slot);
        // Initial state is undefined at the requested width.
        try std.testing.expect(circuit.readState(comp.state_handle).equals(BitVecState.undefined_(w)));

        // Round-trip a defined value to confirm the slot dispatches to the
        // right pool's storage on both read and write.
        circuit.writeState(comp.state_handle, BitVecState.high(w));
        try std.testing.expect(circuit.readState(comp.state_handle).equals(BitVecState.high(w)));
    }
}

test "Circuit: mixed-width components allocate in independent tiers" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const scalar = try circuit.createComponent(.{ .wire = .{} }, 1);
    const bus4 = try circuit.createComponent(.{ .wire = .{} }, 4);
    const bus8 = try circuit.createComponent(.{ .wire = .{} }, 8);
    const scalar2 = try circuit.createComponent(.{ .wire = .{} }, 1);

    // Each width gets its own tier; same-width components share a tier
    // and receive dense slot indices within it.
    try std.testing.expectEqual(@as(u8, 1), scalar.state_handle.tier);
    try std.testing.expectEqual(@as(u32, 0), scalar.state_handle.slot);
    try std.testing.expectEqual(@as(u8, 4), bus4.state_handle.tier);
    try std.testing.expectEqual(@as(u32, 0), bus4.state_handle.slot);
    try std.testing.expectEqual(@as(u8, 8), bus8.state_handle.tier);
    try std.testing.expectEqual(@as(u32, 0), bus8.state_handle.slot);
    try std.testing.expectEqual(@as(u8, 1), scalar2.state_handle.tier);
    try std.testing.expectEqual(@as(u32, 1), scalar2.state_handle.slot);

    // Writes to one tier must not bleed into another.
    circuit.writeState(scalar.state_handle, BitVecState.high(1));
    circuit.writeState(bus4.state_handle, BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 });
    circuit.writeState(bus8.state_handle, BitVecState.low(8));
    circuit.writeState(scalar2.state_handle, BitVecState.low(1));

    try std.testing.expect(circuit.readState(scalar.state_handle).equals(BitVecState.high(1)));
    try std.testing.expectEqual(@as(u64, 0b1010), circuit.readState(bus4.state_handle).value);
    try std.testing.expectEqual(@as(u64, 0b1111), circuit.readState(bus4.state_handle).defined);
    try std.testing.expect(circuit.readState(bus8.state_handle).equals(BitVecState.low(8)));
    try std.testing.expect(circuit.readState(scalar2.state_handle).equals(BitVecState.low(1)));
}

test "Circuit: oscillation exhausts a settle budget and cannot resume partial state" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const enable = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const gate = try circuit.createComponent(.{ .and_gate = .{} }, 1);
    const inv = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(.{ enable, "out" }, .{ gate, "a" });
    try circuit.connect(.{ inv, "out" }, .{ gate, "b" });
    try circuit.connect(.{ gate, "out" }, .{ inv, "in" });
    try circuit.propagateEvent(enable, BitVecState.low(1));
    try std.testing.expect(!circuit.settle_failed);
    try std.testing.expectError(error.NoSettle, circuit.propagateEvent(enable, BitVecState.high(1)));
    try std.testing.expect(circuit.settle_failed);
    try std.testing.expectEqual(@as(usize, 0), circuit.event_queue.heap.items.len);
    try std.testing.expectEqual(@as(usize, 0), circuit.changed_at_step.items.len);
    try std.testing.expect(circuit.readState(gate.state_handle).isUndefined());
    try std.testing.expectError(error.NoSettle, circuit.propagate());
    try std.testing.expectError(error.NoSettle, circuit.propagateEvent(enable, BitVecState.low(1)));
}

test "Circuit: inertial gates reject pulses through the delay boundary" {
    const Case = struct { fall_time: Timestamp, final_time: Timestamp };
    const cases = [_]Case{
        .{ .fall_time = PROPAGATION_DELAY, .final_time = PROPAGATION_DELAY + 1 },
        .{ .fall_time = PROPAGATION_DELAY + 1, .final_time = PROPAGATION_DELAY + 1 },
        .{ .fall_time = PROPAGATION_DELAY + 2, .final_time = (PROPAGATION_DELAY * 2) + 3 },
    };

    for (cases) |case| {
        var circuit = try Circuit.init();
        defer circuit.deinit();
        const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const inv = try circuit.createComponent(.{ .not_gate = .{} }, 1);
        const probe = try circuit.createComponent(.{ .wire = .{} }, 1);
        try circuit.connect(input.port(OUT_PORT_NAME), inv.port(IN_PORT_NAME));
        try circuit.connect(inv.port(OUT_PORT_NAME), probe.port(IN_PORT_NAME));
        circuit.writeState(input.state_handle, BitVecState.low(1));
        circuit.writeState(inv.state_handle, BitVecState.high(1));
        circuit.writeState(probe.state_handle, BitVecState.high(1));

        try circuit.event_queue.add(.{
            .timestamp = 1,
            .component = input,
            .new_state = BitVecState.high(1),
        });
        try circuit.event_queue.add(.{
            .timestamp = case.fall_time,
            .component = input,
            .new_state = BitVecState.low(1),
        });
        try circuit.propagate();

        try std.testing.expect(circuit.readState(inv.state_handle).equals(BitVecState.high(1)));
        try std.testing.expect(circuit.readState(probe.state_handle).equals(BitVecState.high(1)));
        try std.testing.expectEqual(case.final_time, circuit.current_time);
    }
}

test "Circuit: inertial cancellation applies to a whole multi-bit gate event" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const inv = try circuit.createComponent(.{ .not_gate = .{} }, 4);
    try circuit.connect(input.port(OUT_PORT_NAME), inv.port(IN_PORT_NAME));
    const low = BitVecState.low(4);
    const high = BitVecState.high(4);
    circuit.writeState(input.state_handle, low);
    circuit.writeState(inv.state_handle, high);

    try circuit.event_queue.add(.{
        .timestamp = 1,
        .component = input,
        .new_state = .{ .value = 0b1010, .defined = 0b1111, .width = 4 },
    });
    try circuit.event_queue.add(.{
        .timestamp = PROPAGATION_DELAY + 1,
        .component = input,
        .new_state = low,
    });
    try circuit.propagate();

    try std.testing.expect(circuit.readState(inv.state_handle).equals(high));
    try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY + 1), circuit.current_time);
}

test "Circuit: same-timestamp transport collisions follow insertion order" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);

    try circuit.event_queue.add(.{
        .timestamp = 1,
        .component = input,
        .new_state = BitVecState.low(1),
    });
    try circuit.event_queue.add(.{
        .timestamp = 1,
        .component = input,
        .new_state = BitVecState.high(1),
    });
    try circuit.propagate();

    try std.testing.expect(circuit.readState(input.state_handle).equals(BitVecState.high(1)));
}

test "Circuit: identical pending gate targets retain their deadline" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const gate = try circuit.createComponent(.{ .not_gate = .{} }, 1);

    try circuit.scheduleInertial(gate, BitVecState.high(1), 1);
    const generation = gate.pending_generation;
    try circuit.scheduleInertial(gate, BitVecState.high(1), 3);

    try std.testing.expectEqual(generation, gate.pending_generation);
    try std.testing.expectEqual(@as(usize, 1), circuit.event_queue.heap.items.len);

    try circuit.scheduleInertial(gate, BitVecState.low(1), 3);
    try std.testing.expect(gate.pending_generation != generation);
    try std.testing.expectEqual(@as(usize, 2), circuit.event_queue.heap.items.len);

    // Returning to the committed undefined state cancels both queued
    // generations; they drain later as stale events without changing state.
    try circuit.scheduleInertial(gate, BitVecState.undefined_(1), 4);
    try std.testing.expectEqual(@as(u32, 0), gate.pending_generation);
    try circuit.propagate();
    try std.testing.expect(circuit.readState(gate.state_handle).isUndefined());
}

test "Circuit: wire-like components retain transport delay" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const wire = try circuit.createComponent(.{ .wire = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), wire.port(IN_PORT_NAME));
    circuit.writeState(input.state_handle, BitVecState.low(1));
    circuit.writeState(wire.state_handle, BitVecState.low(1));

    try circuit.event_queue.add(.{
        .timestamp = 1,
        .component = input,
        .new_state = BitVecState.high(1),
    });
    try circuit.event_queue.add(.{
        .timestamp = PROPAGATION_DELAY + 1,
        .component = input,
        .new_state = BitVecState.low(1),
    });
    try circuit.propagate();

    try std.testing.expect(circuit.readState(wire.state_handle).equals(BitVecState.low(1)));
    try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY + 1), circuit.current_time);
}

test "Circuit: a boundary pin adds no delay" {
    // root -> not, against root -> pin -> pin -> not: the two inverters
    // change at the same timestamp.
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const root = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const direct = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    const outer = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const inner = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const wrapped = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    // Consumers first, drivers last: the order the flattener emits.
    try circuit.connect(inner.port(OUT_PORT_NAME), wrapped.port(IN_PORT_NAME));
    try circuit.connect(outer.port(OUT_PORT_NAME), inner.port(IN_PORT_NAME));
    try circuit.connect(root.port(OUT_PORT_NAME), direct.port(IN_PORT_NAME));
    try circuit.connect(root.port(OUT_PORT_NAME), outer.port(IN_PORT_NAME));

    try circuit.propagateEvent(root, BitVecState.high(1));

    try std.testing.expect(outer.folded and inner.folded);
    try std.testing.expect(circuit.readState(direct.state_handle).equals(BitVecState.low(1)));
    try std.testing.expect(circuit.readState(wrapped.state_handle).equals(BitVecState.low(1)));
    // One root drive and one gate: nothing later is left in the queue.
    try std.testing.expectEqual(@as(Timestamp, 2 * PROPAGATION_DELAY), circuit.current_time);
    // The pins read as their driver does, and the gates are fed by it directly.
    try std.testing.expect(circuit.readState(outer.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(inner.state_handle).equals(BitVecState.high(1)));
    try std.testing.expectEqualSlices(*Component, &.{ direct, wrapped }, root.outputs.items);
}

test "Circuit: a pin with a driver refuses a host drive" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const root = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const gate = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    const pin = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const reader = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(root.port(OUT_PORT_NAME), gate.port(IN_PORT_NAME));
    try circuit.connect(gate.port(OUT_PORT_NAME), pin.port(IN_PORT_NAME));
    try circuit.connect(pin.port(OUT_PORT_NAME), reader.port(IN_PORT_NAME));
    try circuit.propagateEvent(root, BitVecState.low(1));

    // Refused before and after the fold, and the driver's output is untouched.
    try std.testing.expectError(error.DrivenPin, circuit.propagateEvent(pin, BitVecState.low(1)));
    try std.testing.expect(circuit.readState(gate.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(pin.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(reader.state_handle).equals(BitVecState.low(1)));
}

test "Circuit: a consumer connected after the fold reads the pin's driver" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const root = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const pin = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const late = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(root.port(OUT_PORT_NAME), pin.port(IN_PORT_NAME));
    try circuit.propagateEvent(root, BitVecState.low(1));
    try std.testing.expect(pin.folded);

    try circuit.connect(pin.port(OUT_PORT_NAME), late.port(IN_PORT_NAME));
    try circuit.propagateEvent(root, BitVecState.high(1));
    try std.testing.expect(circuit.readState(late.state_handle).equals(BitVecState.low(1)));
}

test "Circuit: a pin with two drivers or a driver of another width is not folded" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const both = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const wide = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const narrow = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    try circuit.connect(a.port(OUT_PORT_NAME), both.port(IN_PORT_NAME));
    try circuit.connect(b.port(OUT_PORT_NAME), both.port(IN_PORT_NAME));
    try circuit.connect(wide.port(OUT_PORT_NAME), narrow.port(IN_PORT_NAME));

    try circuit.propagateEvent(a, BitVecState.high(1));
    try std.testing.expect(!both.folded and !narrow.folded);
    try std.testing.expect(circuit.readState(both.state_handle).equals(BitVecState.high(1)));
}

test "Circuit: a ring of pins is left alone and settles" {
    // p1 -> p2 -> p1, with a pin and a gate hanging off the ring. No gate
    // breaks the ring; the validator rejects it (E008), and a topology that
    // reaches the engine anyway must not spin.
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const p1 = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const p2 = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const tail = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const reader = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    const root = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const other = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(p1.port(OUT_PORT_NAME), p2.port(IN_PORT_NAME));
    try circuit.connect(p2.port(OUT_PORT_NAME), p1.port(IN_PORT_NAME));
    try circuit.connect(p2.port(OUT_PORT_NAME), tail.port(IN_PORT_NAME));
    try circuit.connect(tail.port(OUT_PORT_NAME), reader.port(IN_PORT_NAME));
    try circuit.connect(root.port(OUT_PORT_NAME), other.port(IN_PORT_NAME));

    try circuit.propagate();
    try circuit.propagateEvent(root, BitVecState.high(1));

    try std.testing.expect(!p1.folded and !p2.folded and !tail.folded);
    try std.testing.expect(!circuit.settle_failed);
    try std.testing.expect(circuit.readState(p1.state_handle).isUndefined());
    try std.testing.expect(circuit.readState(reader.state_handle).isUndefined());
    try std.testing.expect(circuit.readState(other.state_handle).equals(BitVecState.low(1)));
    try std.testing.expectEqual(@as(Timestamp, 2 * PROPAGATION_DELAY), circuit.current_time);
    try std.testing.expectError(error.DrivenPin, circuit.propagateEvent(p1, BitVecState.high(1)));
}

test "Circuit: a ring of pins with a second driver still advances time" {
    // The ring can be reached here: p1 reads both the root pin and p2. With
    // two drivers p1 stays a delayed relay, and p2 folds into it, so p1 reads
    // its own slot back: a change costs one delay and then finds nothing left
    // to change. It never loops at one timestamp.
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const root = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const p1 = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const p2 = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    try circuit.connect(root.port(OUT_PORT_NAME), p1.port(IN_PORT_NAME));
    try circuit.connect(p2.port(OUT_PORT_NAME), p1.port(IN_PORT_NAME));
    try circuit.connect(p1.port(OUT_PORT_NAME), p2.port(IN_PORT_NAME));

    try circuit.propagateEvent(root, BitVecState.high(1));
    try std.testing.expect(!circuit.settle_failed);
    try std.testing.expect(!p1.folded and p2.folded);
    try std.testing.expect(circuit.readState(p2.state_handle).equals(BitVecState.high(1)));
    try std.testing.expectEqual(@as(Timestamp, 2 * PROPAGATION_DELAY), circuit.current_time);

    try circuit.propagateEvent(root, BitVecState.low(1));
    try std.testing.expect(!circuit.settle_failed);
}

test "Circuit: a ring through a pin and a wire settles at once" {
    // pin -> wire -> pin. The pin folds into the wire, which then reads its
    // own slot: a change finds nothing left to change, at any timestamp.
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const pin = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const wire = try circuit.createComponent(.{ .wire = .{} }, 1);
    const reader = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(pin.port(OUT_PORT_NAME), wire.port(IN_PORT_NAME));
    try circuit.connect(wire.port(OUT_PORT_NAME), pin.port(IN_PORT_NAME));
    try circuit.connect(pin.port(OUT_PORT_NAME), reader.port(IN_PORT_NAME));

    try circuit.propagate();
    try std.testing.expect(pin.folded);
    try std.testing.expect(circuit.readState(wire.state_handle).isUndefined());

    // Force a value into the ring, as no host can: it holds and settles.
    try circuit.propagateEvent(wire, BitVecState.high(1));
    try std.testing.expect(!circuit.settle_failed);
    try std.testing.expect(circuit.readState(pin.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(reader.state_handle).equals(BitVecState.low(1)));
    try std.testing.expectEqual(@as(Timestamp, 2 * PROPAGATION_DELAY), circuit.current_time);
}

test "Circuit: staged gates can become valid after an upstream rejection" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const upstream = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    const downstream = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), upstream.port(IN_PORT_NAME));
    try circuit.connect(upstream.port(OUT_PORT_NAME), downstream.port(IN_PORT_NAME));
    circuit.writeState(input.state_handle, BitVecState.low(1));
    circuit.writeState(upstream.state_handle, BitVecState.high(1));
    circuit.writeState(downstream.state_handle, BitVecState.high(1));

    // Both low targets initially project. The upstream target is unsupported
    // by input=low, which restores upstream=high and makes downstream=low
    // supported in the next simultaneous validation round.
    try circuit.scheduleInertial(upstream, BitVecState.low(1), 0);
    try circuit.scheduleInertial(downstream, BitVecState.low(1), 0);
    try circuit.propagate();

    try std.testing.expect(circuit.readState(upstream.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(downstream.state_handle).equals(BitVecState.low(1)));
    try std.testing.expectEqual(@as(Timestamp, PROPAGATION_DELAY), circuit.current_time);
}

test "Circuit: rejected gates retain corrective transitions scheduled after validation" {
    var circuit = try Circuit.init();
    defer circuit.deinit();
    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const gate = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), gate.port(IN_PORT_NAME));
    circuit.writeState(input.state_handle, BitVecState.low(1));

    // The low target is rejected at t=5. Recalculation then schedules the
    // supported high target for t=10; timestamp scratch cleanup must retain it.
    try circuit.scheduleInertial(gate, BitVecState.low(1), 0);
    try circuit.propagate();

    try std.testing.expect(circuit.readState(gate.state_handle).equals(BitVecState.high(1)));
    try std.testing.expectEqual(@as(u32, 0), gate.pending_generation);
    try std.testing.expectEqual(PROPAGATION_DELAY * 2, circuit.current_time);
}

test "Circuit: lazy tier init only allocates tiers actually used" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    // Empty Circuit: every tier slot is null.
    for (circuit.tiers) |maybe_pool| {
        try std.testing.expect(maybe_pool == null);
    }

    // After allocating at width 4: only tier 4 exists.
    _ = try circuit.createComponent(.{ .wire = .{} }, 4);
    try std.testing.expect(circuit.tiers[4] != null);
    try std.testing.expect(circuit.tiers[1] == null);
    try std.testing.expect(circuit.tiers[8] == null);
    try std.testing.expect(circuit.tiers[64] == null);
    // Tier 0 stays null forever (reserved/unused under `tier = width`).
    try std.testing.expect(circuit.tiers[0] == null);

    // After allocating at width 1: tiers 1 and 4 exist; others still null.
    _ = try circuit.createComponent(.{ .wire = .{} }, 1);
    try std.testing.expect(circuit.tiers[1] != null);
    try std.testing.expect(circuit.tiers[4] != null);
    try std.testing.expect(circuit.tiers[8] == null);
    try std.testing.expect(circuit.tiers[64] == null);
}

test "Circuit: deinit frees every allocated tier with mixed widths" {
    // Build a Circuit that touches four different tiers, then deinit.
    // Zig's debug allocator catches double-frees and leaks at scope exit;
    // a clean test pass here is the evidence that deinit walks every
    // non-null tier and frees its ArrayLists.
    var circuit = try Circuit.init();
    _ = try circuit.createComponent(.{ .wire = .{} }, 1);
    _ = try circuit.createComponent(.{ .wire = .{} }, 4);
    _ = try circuit.createComponent(.{ .wire = .{} }, 8);
    _ = try circuit.createComponent(.{ .wire = .{} }, 64);
    // Force allocator growth in each tier so deinit has buffers to free.
    var i: usize = 0;
    while (i < 5) : (i += 1) {
        _ = try circuit.createComponent(.{ .wire = .{} }, 4);
        _ = try circuit.createComponent(.{ .wire = .{} }, 8);
    }
    circuit.deinit();
}

// ============================================================================
// End-to-end engine tests over the BitVecState / pool surface. State lives
// exclusively in the per-tier SoA pool; `Circuit.createComponent` allocates
// a slot per component and `propagate()` writes through `Circuit.writeState`.
// ============================================================================

test "engine: pool view tracks state across a propagation chain" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const not_gate = try circuit.createComponent(.{ .not_gate = .{} }, 1);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), not_gate.port(IN_PORT_NAME));
    try circuit.connect(not_gate.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // Every component got a fresh pool slot.
    try std.testing.expectEqual(@as(u32, 0), input.state_handle.slot);
    try std.testing.expectEqual(@as(u32, 1), not_gate.state_handle.slot);
    try std.testing.expectEqual(@as(u32, 2), out.state_handle.slot);

    try circuit.propagateEvent(input, BitVecState.low(1));

    // NOT(low) = high, output_pin relays it.
    try std.testing.expect(circuit.readState(input.state_handle).equals(BitVecState.low(1)));
    try std.testing.expect(circuit.readState(not_gate.state_handle).equals(BitVecState.high(1)));
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.high(1)));

    try circuit.propagateEvent(input, BitVecState.high(1));
    try std.testing.expect(circuit.readState(not_gate.state_handle).equals(BitVecState.low(1)));
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.low(1)));
}

test "engine: pool slot indices are dense and unique" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    var ids: [70]u32 = undefined;
    for (&ids, 0..) |*slot, i| {
        const comp = try circuit.createComponent(.{ .wire = .{} }, 1);
        slot.* = comp.state_handle.slot;
        try std.testing.expectEqual(@as(u32, @intCast(i)), slot.*);
        // Width=1 components live in tier 1 under the `tier = width` rule.
        try std.testing.expectEqual(@as(u8, 1), comp.state_handle.tier);
    }

    // Slot 64 crossed the first word boundary; confirm the second word
    // actually exists on both buffers of the lazily-initialized tier-1 pool.
    try std.testing.expect(circuit.tiers[1].?.values.items.len >= 2);
    try std.testing.expect(circuit.tiers[1].?.defined.items.len >= 2);
}

test "engine: width=4 AND gate propagates bit-by-bit through full circuit" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const gate = try circuit.createComponent(.{ .and_gate = .{} }, 4);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 4);
    try circuit.connect(a.port(OUT_PORT_NAME), gate.port(A_PORT_NAME));
    try circuit.connect(b.port(OUT_PORT_NAME), gate.port(B_PORT_NAME));
    try circuit.connect(gate.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // 0b1100 AND 0b1010 = 0b1000 (only bit 3 high in both operands).
    try circuit.propagateEvent(a, BitVecState{ .value = 0b1100, .defined = 0b1111, .width = 4 });
    try circuit.propagateEvent(b, BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b1000), result.value);
    try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
    try std.testing.expectEqual(@as(u8, 4), result.width);

    // All-ones AND zero = zero across every bit.
    try circuit.propagateEvent(a, BitVecState.high(4));
    try circuit.propagateEvent(b, BitVecState.low(4));
    result = circuit.readState(out.state_handle);
    try std.testing.expect(result.equals(BitVecState.low(4)));

    // Mixed-defined operand: defined-low at any bit forces the result
    // bit low even when the other operand is undefined there.
    //   a (LSB..MSB): hi, undef, lo, hi -> value=0b1001, defined=0b1101
    //   b (LSB..MSB): hi, hi,    hi, hi -> value=0b1111, defined=0b1111
    //   result:       hi, undef, lo, hi -> value=0b1001, defined=0b1101
    try circuit.propagateEvent(a, BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 });
    try circuit.propagateEvent(b, BitVecState.high(4));
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b1001), result.value);
    try std.testing.expectEqual(@as(u64, 0b1101), result.defined);
}

test "engine: width=4 NOT gate flips defined bits, preserves undefined" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const inverter = try circuit.createComponent(.{ .not_gate = .{} }, 4);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 4);
    try circuit.connect(input.port(OUT_PORT_NAME), inverter.port(IN_PORT_NAME));
    try circuit.connect(inverter.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // NOT 0b1010 = 0b0101.
    try circuit.propagateEvent(input, BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b0101), result.value);
    try std.testing.expectEqual(@as(u64, 0b1111), result.defined);

    // NOT all-high = all-low.
    try circuit.propagateEvent(input, BitVecState.high(4));
    result = circuit.readState(out.state_handle);
    try std.testing.expect(result.equals(BitVecState.low(4)));

    // Mixed: undefined bits stay undefined; defined bits flip.
    //   input  (LSB..MSB): hi, undef, lo, hi -> value=0b1001, defined=0b1101
    //   output (LSB..MSB): lo, undef, hi, lo -> value=0b0100, defined=0b1101
    try circuit.propagateEvent(input, BitVecState{ .value = 0b1001, .defined = 0b1101, .width = 4 });
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b0100), result.value);
    try std.testing.expectEqual(@as(u64, 0b1101), result.defined);
}

test "engine: width=64 NOT gate handles full-register patterns" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 64);
    const inverter = try circuit.createComponent(.{ .not_gate = .{} }, 64);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 64);
    try circuit.connect(input.port(OUT_PORT_NAME), inverter.port(IN_PORT_NAME));
    try circuit.connect(inverter.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // NOT 0xF0F0... = 0x0F0F...
    try circuit.propagateEvent(input, BitVecState{
        .value = 0xF0F0F0F0F0F0F0F0,
        .defined = std.math.maxInt(u64),
        .width = 64,
    });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0x0F0F0F0F0F0F0F0F), result.value);
    try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.defined);

    // NOT all-high = all-low at width 64.
    try circuit.propagateEvent(input, BitVecState.high(64));
    result = circuit.readState(out.state_handle);
    try std.testing.expect(result.equals(BitVecState.low(64)));
}

test "engine: width=4 wire passes multi-bit state through unchanged" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const buf = try circuit.createComponent(.{ .wire = .{} }, 4);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 4);
    try circuit.connect(input.port(OUT_PORT_NAME), buf.port(IN_PORT_NAME));
    try circuit.connect(buf.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    try circuit.propagateEvent(input, BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 });
    const result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b1010), result.value);
    try std.testing.expectEqual(@as(u64, 0b1111), result.defined);
}

test "engine: width=8 LED records the driven state across all bits" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 8);
    const led = try circuit.createComponent(.{ .led = .{} }, 8);
    try circuit.connect(input.port(OUT_PORT_NAME), led.port(IN_PORT_NAME));

    try circuit.propagateEvent(input, BitVecState{ .value = 0xAB, .defined = 0xFF, .width = 8 });
    const driven = circuit.readState(led.state_handle);
    try std.testing.expectEqual(@as(u64, 0xAB), driven.value);
    try std.testing.expectEqual(@as(u64, 0xFF), driven.defined);

    try circuit.propagateEvent(input, BitVecState.undefined_(8));
    try std.testing.expect(circuit.readState(led.state_handle).equals(BitVecState.undefined_(8)));
}

test "engine: width=2 AND gate covers two-bit combinations including undefined" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 2);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 2);
    const gate = try circuit.createComponent(.{ .and_gate = .{} }, 2);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 2);
    try circuit.connect(a.port(OUT_PORT_NAME), gate.port(A_PORT_NAME));
    try circuit.connect(b.port(OUT_PORT_NAME), gate.port(B_PORT_NAME));
    try circuit.connect(gate.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // 0b01 AND 0b10 = 0b00: no bit position has both operands high.
    try circuit.propagateEvent(a, BitVecState{ .value = 0b01, .defined = 0b11, .width = 2 });
    try circuit.propagateEvent(b, BitVecState{ .value = 0b10, .defined = 0b11, .width = 2 });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b00), result.value);
    try std.testing.expectEqual(@as(u64, 0b11), result.defined);
    try std.testing.expectEqual(@as(u8, 2), result.width);

    // 0b11 AND 0b10 = 0b10: bit 1 is high in both operands; bit 0 fails.
    try circuit.propagateEvent(a, BitVecState{ .value = 0b11, .defined = 0b11, .width = 2 });
    try circuit.propagateEvent(b, BitVecState{ .value = 0b10, .defined = 0b11, .width = 2 });
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b10), result.value);
    try std.testing.expectEqual(@as(u64, 0b11), result.defined);

    // Mixed-defined: a (bit 0..1) = undef, hi -> value=0b10, defined=0b10;
    //                b (bit 0..1) = hi,    hi -> value=0b11, defined=0b11.
    // Result bit 1 = hi (both defined-high); bit 0 stays undefined.
    try circuit.propagateEvent(a, BitVecState{ .value = 0b10, .defined = 0b10, .width = 2 });
    try circuit.propagateEvent(b, BitVecState.high(2));
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b10), result.value);
    try std.testing.expectEqual(@as(u64, 0b10), result.defined);
}

test "engine: width=8 NOT gate inverts a byte and preserves undefined nibbles" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 8);
    const inverter = try circuit.createComponent(.{ .not_gate = .{} }, 8);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 8);
    try circuit.connect(input.port(OUT_PORT_NAME), inverter.port(IN_PORT_NAME));
    try circuit.connect(inverter.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // NOT 0xAA = 0x55: alternating bit pattern flips perfectly.
    try circuit.propagateEvent(input, BitVecState{ .value = 0xAA, .defined = 0xFF, .width = 8 });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0x55), result.value);
    try std.testing.expectEqual(@as(u64, 0xFF), result.defined);

    // NOT all-high = all-low at byte width.
    try circuit.propagateEvent(input, BitVecState.high(8));
    result = circuit.readState(out.state_handle);
    try std.testing.expect(result.equals(BitVecState.low(8)));

    // Mixed: upper nibble defined, lower nibble undefined.
    //   input  value=0xA5, defined=0xF0  -> defined bits in value are 0xA0
    //   flip masks (~value & widthMask & defined) = 0x5A & 0xF0 = 0x50
    //   undefined lower nibble stays undefined: value=0x50, defined=0xF0.
    try circuit.propagateEvent(input, BitVecState{ .value = 0xA5, .defined = 0xF0, .width = 8 });
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0x50), result.value);
    try std.testing.expectEqual(@as(u64, 0xF0), result.defined);
}

test "engine: width=64 wire passes a full-register pattern through unchanged" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 64);
    const buf = try circuit.createComponent(.{ .wire = .{} }, 64);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 64);
    try circuit.connect(input.port(OUT_PORT_NAME), buf.port(IN_PORT_NAME));
    try circuit.connect(buf.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // Full-register alternating pattern round-trips bit-for-bit.
    try circuit.propagateEvent(input, BitVecState{
        .value = 0xAAAAAAAAAAAAAAAA,
        .defined = std.math.maxInt(u64),
        .width = 64,
    });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0xAAAAAAAAAAAAAAAA), result.value);
    try std.testing.expectEqual(@as(u64, std.math.maxInt(u64)), result.defined);

    // Mixed defined/undefined halves survive the round-trip: the upper
    // 32 bits are defined to 0xDEADBEEF, the lower 32 are undefined.
    try circuit.propagateEvent(input, BitVecState{
        .value = 0xDEADBEEF00000000,
        .defined = 0xFFFFFFFF00000000,
        .width = 64,
    });
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0xDEADBEEF00000000), result.value);
    try std.testing.expectEqual(@as(u64, 0xFFFFFFFF00000000), result.defined);
}

// ============================================================================
// Slice evaluator tests. Exercise the per-bit shift/mask semantics added in
// S5.1 across width 1, 2, and 4 sources, including the "indexed" form
// `a[i]` lowering to a width-1 slice.
// ============================================================================

test "engine: width-2 slice from a width-4 source extracts bits [1..3)" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const sl = try circuit.createComponent(.{ .slice = .{ .lo = 1, .hi = 3 } }, 2);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 2);
    try circuit.connect(input.port(OUT_PORT_NAME), sl.port(IN_PORT_NAME));
    try circuit.connect(sl.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // 0b1010 with all bits defined: slice [1..3) takes bits 1 and 2 → 0b01.
    try circuit.propagateEvent(input, BitVecState{ .value = 0b1010, .defined = 0b1111, .width = 4 });
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b01), result.value);
    try std.testing.expectEqual(@as(u64, 0b11), result.defined);
    try std.testing.expectEqual(@as(u8, 2), result.width);

    // Undefined source bits propagate undefined into the slice output at
    // the corresponding output positions.
    //   src value=0b0110, defined=0b1011 (bit 2 undef) → slice[1..3)
    //   raw shift gives (0b0110 >> 1) & 0b11 = 0b11, but the pool
    //   canonicalises `value & defined` on write (Pool.write), so the
    //   committed value is 0b11 & 0b01 = 0b01
    //   output defined=(0b1011 >> 1) & 0b11 = 0b101 & 0b11 = 0b01
    try circuit.propagateEvent(input, BitVecState{ .value = 0b0110, .defined = 0b1011, .width = 4 });
    result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b01), result.value);
    try std.testing.expectEqual(@as(u64, 0b01), result.defined);
}

test "engine: width-1 slice models the indexed form a[i]" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    // a[2] lowers to slice with lo=2, hi=3, output width=1.
    const sl = try circuit.createComponent(.{ .slice = .{ .lo = 2, .hi = 3 } }, 1);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 1);
    try circuit.connect(input.port(OUT_PORT_NAME), sl.port(IN_PORT_NAME));
    try circuit.connect(sl.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // 0b0100: only bit 2 is high. a[2] should read high.
    try circuit.propagateEvent(input, BitVecState{ .value = 0b0100, .defined = 0b1111, .width = 4 });
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.high(1)));

    // 0b1011: bit 2 is low. a[2] should read low.
    try circuit.propagateEvent(input, BitVecState{ .value = 0b1011, .defined = 0b1111, .width = 4 });
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.low(1)));

    // Bit 2 undefined: a[2] should read undefined.
    try circuit.propagateEvent(input, BitVecState{ .value = 0b1111, .defined = 0b1011, .width = 4 });
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.undefined_(1)));
}

test "engine: slice [0..2) of a width-4 source covers the low nibble" {
    // Mirrors slice_basic.circ: 4-bit bus → [0..2] → 2-bit sink. Confirms
    // lo=0 (no shift) yields the source's low two bits verbatim.
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const input = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const sl = try circuit.createComponent(.{ .slice = .{ .lo = 0, .hi = 2 } }, 2);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 2);
    try circuit.connect(input.port(OUT_PORT_NAME), sl.port(IN_PORT_NAME));
    try circuit.connect(sl.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    try circuit.propagateEvent(input, BitVecState{ .value = 0b1101, .defined = 0b1111, .width = 4 });
    const result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b01), result.value);
    try std.testing.expectEqual(@as(u64, 0b11), result.defined);
}

// ============================================================================
// Concat evaluator tests. Exercise the per-operand shift-and-OR semantics
// added in S5.2 across mixed widths and undefined inputs.
// ============================================================================

test "engine: concat of four 1-bit inputs assembles a 4-bit bus" {
    // Mirrors concat_four_bits.circ: {a, b, c, d} where each input is
    // width=1. The low bit of the result comes from `a`, the high bit
    // from `d`.
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const c = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const d = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const cat = try circuit.createComponent(.{ .concat = .{} }, 4);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 4);
    try circuit.connect(a.port(OUT_PORT_NAME), .{ cat, "operand_0" });
    try circuit.connect(b.port(OUT_PORT_NAME), .{ cat, "operand_1" });
    try circuit.connect(c.port(OUT_PORT_NAME), .{ cat, "operand_2" });
    try circuit.connect(d.port(OUT_PORT_NAME), .{ cat, "operand_3" });
    try circuit.connect(cat.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // a=1, b=0, c=1, d=1 → result value=0b1101, defined=0b1111.
    try circuit.propagateEvent(a, BitVecState.high(1));
    try circuit.propagateEvent(b, BitVecState.low(1));
    try circuit.propagateEvent(c, BitVecState.high(1));
    try circuit.propagateEvent(d, BitVecState.high(1));
    var result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b1101), result.value);
    try std.testing.expectEqual(@as(u64, 0b1111), result.defined);

    // All low → all zero, fully defined.
    try circuit.propagateEvent(a, BitVecState.low(1));
    try circuit.propagateEvent(c, BitVecState.low(1));
    try circuit.propagateEvent(d, BitVecState.low(1));
    result = circuit.readState(out.state_handle);
    try std.testing.expect(result.equals(BitVecState.low(4)));
}

test "engine: concat propagates undefined operand bits as undefined output bits" {
    // Operand `b` is undefined; the output bit corresponding to b's
    // position must read undefined regardless of the other operands.
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const c = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const d = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const cat = try circuit.createComponent(.{ .concat = .{} }, 4);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 4);
    try circuit.connect(a.port(OUT_PORT_NAME), .{ cat, "operand_0" });
    try circuit.connect(b.port(OUT_PORT_NAME), .{ cat, "operand_1" });
    try circuit.connect(c.port(OUT_PORT_NAME), .{ cat, "operand_2" });
    try circuit.connect(d.port(OUT_PORT_NAME), .{ cat, "operand_3" });
    try circuit.connect(cat.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    try circuit.propagateEvent(a, BitVecState.high(1));
    try circuit.propagateEvent(b, BitVecState.undefined_(1));
    try circuit.propagateEvent(c, BitVecState.high(1));
    try circuit.propagateEvent(d, BitVecState.low(1));
    const result = circuit.readState(out.state_handle);
    // bit 0 = hi (a=1), bit 1 = undef (b), bit 2 = hi (c=1), bit 3 = lo (d=0)
    try std.testing.expectEqual(@as(u64, 0b0101), result.value & result.defined);
    try std.testing.expectEqual(@as(u64, 0b1101), result.defined);
}

test "engine: concat of mixed-width operands sums widths into output position" {
    // Operands: a (width 2), b (width 1). Output width = 3.
    // The low 2 bits of the output come from a; bit 2 comes from b.
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 2);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const cat = try circuit.createComponent(.{ .concat = .{} }, 3);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 3);
    try circuit.connect(a.port(OUT_PORT_NAME), .{ cat, "operand_0" });
    try circuit.connect(b.port(OUT_PORT_NAME), .{ cat, "operand_1" });
    try circuit.connect(cat.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));

    // a = 0b10 (high bit set), b = 1 (high). Result should be 0b110.
    try circuit.propagateEvent(a, BitVecState{ .value = 0b10, .defined = 0b11, .width = 2 });
    try circuit.propagateEvent(b, BitVecState.high(1));
    const result = circuit.readState(out.state_handle);
    try std.testing.expectEqual(@as(u64, 0b110), result.value);
    try std.testing.expectEqual(@as(u64, 0b111), result.defined);
    try std.testing.expectEqual(@as(u8, 3), result.width);
}

test "memory.reset frees the arena and the allocator stays usable" {
    {
        var circuit = try Circuit.init();
        const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const g = try circuit.createComponent(.{ .and_gate = .{} }, 1);
        try circuit.connect(a.port(OUT_PORT_NAME), g.port(A_PORT_NAME));
        try circuit.connect(b.port(OUT_PORT_NAME), g.port(B_PORT_NAME));
        circuit.deinit();
    }
    try std.testing.expect(memory.arenaCapacityForTest() > 0);
    memory.reset();
    try std.testing.expectEqual(@as(usize, 0), memory.arenaCapacityForTest());

    var circuit = try Circuit.init();
    defer circuit.deinit();
    const a = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const b = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const g = try circuit.createComponent(.{ .and_gate = .{} }, 1);
    try circuit.connect(a.port(OUT_PORT_NAME), g.port(A_PORT_NAME));
    try circuit.connect(b.port(OUT_PORT_NAME), g.port(B_PORT_NAME));
    try circuit.propagateEvent(a, BitVecState.high(1));
    try circuit.propagateEvent(b, BitVecState.high(1));
    try std.testing.expect(circuit.readState(g.state_handle).equals(BitVecState.high(1)));
}

// ============================================================================
// Memory tests. The kind, plane allocation, connect policy, and the
// asynchronous read; the RAM write path and the host hooks have their own
// sections below once they land.
// ============================================================================

fn romKind(addr_width: u8) !Component.Kind {
    return memoryKind(.rom, addr_width);
}

fn ramKind(addr_width: u8) !Component.Kind {
    return memoryKind(.ram, addr_width);
}

// Fills every cell with its own index, fully defined.
fn fillCellsWithIndex(mem: *Component) void {
    const cells = &mem.kind.memory.cells;
    const mask = widthMask(mem.state_handle.tier);
    for (cells.values, cells.defined, 0..) |*value, *defined, i| {
        value.* = @as(u64, @intCast(i)) & mask;
        defined.* = mask;
    }
}

test "memory: unloaded cells read undefined" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const rom = try circuit.createComponent(try romKind(4), 8);
    try circuit.connect(addr.port(OUT_PORT_NAME), rom.port(ADDR_PORT_NAME));

    try circuit.propagateEvent(addr, BitVecState.fromRaw(3, 0xF, 4));
    try std.testing.expect(circuit.readState(rom.state_handle).equals(BitVecState.undefined_(8)));
    try std.testing.expectEqual(@as(u64, 0), memoryCells(rom).?.defined[3]);
    try std.testing.expectEqual(@as(usize, 16), memoryCells(rom).?.wordCount());
}

test "memory: async read through undefined addr" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
    const rom = try circuit.createComponent(try romKind(4), 8);
    const out = try circuit.createComponent(.{ .output_pin = .{} }, 8);
    try circuit.connect(addr.port(OUT_PORT_NAME), rom.port(ADDR_PORT_NAME));
    try circuit.connect(rom.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));
    fillCellsWithIndex(rom);

    try circuit.propagateEvent(addr, BitVecState.fromRaw(3, 0xF, 4));
    try std.testing.expect(circuit.readState(rom.state_handle).equals(BitVecState.fromRaw(3, 0xFF, 8)));
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.fromRaw(3, 0xFF, 8)));

    // Bit 3 of the address undefined: the whole word is undefined.
    try circuit.propagateEvent(addr, BitVecState.fromRaw(3, 0b0111, 4));
    try std.testing.expect(circuit.readState(rom.state_handle).equals(BitVecState.undefined_(8)));
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.undefined_(8)));

    try circuit.propagateEvent(addr, BitVecState.fromRaw(5, 0xF, 4));
    try std.testing.expect(circuit.readState(out.state_handle).equals(BitVecState.fromRaw(5, 0xFF, 8)));
}

test "memory: connect policy per mode" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const src = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const rom = try circuit.createComponent(try romKind(2), 8);
    const ram = try circuit.createComponent(try ramKind(2), 8);

    try circuit.connect(src.port(OUT_PORT_NAME), rom.port(ADDR_PORT_NAME));
    for ([_][]const u8{ DIN_PORT_NAME, WE_PORT_NAME, CLK_PORT_NAME, IN_PORT_NAME }) |port_name| {
        try std.testing.expectError(error.InvalidInputPort, circuit.connect(src.port(OUT_PORT_NAME), rom.port(port_name)));
    }
    try std.testing.expect(rom.kind.memory.din == null);

    for ([_][]const u8{ ADDR_PORT_NAME, DIN_PORT_NAME, WE_PORT_NAME, CLK_PORT_NAME }) |port_name| {
        try circuit.connect(src.port(OUT_PORT_NAME), ram.port(port_name));
    }
    try std.testing.expect(ram.kind.memory.addr == src and ram.kind.memory.clk == src);
    for ([_][]const u8{ IN_PORT_NAME, A_PORT_NAME, B_PORT_NAME }) |port_name| {
        try std.testing.expectError(error.InvalidInputPort, circuit.connect(src.port(OUT_PORT_NAME), ram.port(port_name)));
    }

    const unwired = try circuit.createComponent(try romKind(2), 8);
    try std.testing.expect(memoryReadOut(&circuit, unwired).equals(BitVecState.undefined_(8)));
    const wire = try circuit.createComponent(.{ .wire = .{} }, 1);
    try std.testing.expect(memoryCells(wire) == null);
}

test "memory: createComponent rejects addr_width out of range" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    try std.testing.expectError(error.InvalidAddrWidth, circuit.createComponent(try romKind(0), 8));
    try std.testing.expectError(error.InvalidAddrWidth, circuit.createComponent(try romKind(17), 8));

    const narrow = try circuit.createComponent(try romKind(1), 8);
    try std.testing.expectEqual(@as(usize, 2), narrow.kind.memory.cells.values.len);
    try std.testing.expectEqual(@as(usize, 2), narrow.kind.memory.cells.defined.len);

    const wide = try circuit.createComponent(try ramKind(16), 8);
    const cells = memoryCells(wide).?;
    try std.testing.expectEqual(@as(usize, 65536), cells.values.len);
    try std.testing.expectEqual(@as(usize, 65536), cells.defined.len);
    for (cells.values, cells.defined) |value, defined| {
        try std.testing.expectEqual(@as(u64, 0), value);
        try std.testing.expectEqual(@as(u64, 0), defined);
    }
}

test "memory: delay class is gate delay" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 2);
    const rom = try circuit.createComponent(try romKind(2), 4);
    try circuit.connect(addr.port(OUT_PORT_NAME), rom.port(ADDR_PORT_NAME));
    fillCellsWithIndex(rom);

    // The input event commits at +PROPAGATION_DELAY, the rom's re-evaluation
    // lands one gate delay later: a wire-class memory would settle at +6.
    try circuit.propagateEvent(addr, BitVecState.fromRaw(1, 0x3, 2));
    try std.testing.expectEqual(@as(Timestamp, 2 * PROPAGATION_DELAY), circuit.current_time);
    try std.testing.expect(circuit.readState(rom.state_handle).equals(BitVecState.fromRaw(1, 0xF, 4)));
}

// ----------------------------------------------------------------------------
// RAM rising-edge write.
// ----------------------------------------------------------------------------

const RamHarness = struct {
    circuit: Circuit,
    addr: *Component,
    din: *Component,
    we: *Component,
    clk: *Component,
    ram: *Component,

    /// A ram [W, A] with one input pin per port; `we_width` lets a test
    /// drive the control port from a wider signal.
    fn init(data_width: u8, addr_width: u8, we_width: u8) !RamHarness {
        var circuit = try Circuit.init();
        errdefer circuit.deinit();
        const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, addr_width);
        const din = try circuit.createComponent(.{ .input_pin_gate = .{} }, data_width);
        const we = try circuit.createComponent(.{ .input_pin_gate = .{} }, we_width);
        const clk = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
        const ram = try circuit.createComponent(try ramKind(addr_width), data_width);
        try circuit.connect(addr.port(OUT_PORT_NAME), ram.port(ADDR_PORT_NAME));
        try circuit.connect(din.port(OUT_PORT_NAME), ram.port(DIN_PORT_NAME));
        try circuit.connect(we.port(OUT_PORT_NAME), ram.port(WE_PORT_NAME));
        try circuit.connect(clk.port(OUT_PORT_NAME), ram.port(CLK_PORT_NAME));
        return .{ .circuit = circuit, .addr = addr, .din = din, .we = we, .clk = clk, .ram = ram };
    }

    fn deinit(self: *RamHarness) void {
        self.circuit.deinit();
    }

    fn drive(self: *RamHarness, pin: *Component, value: u64, defined: u64) !void {
        try self.circuit.propagateEvent(pin, BitVecState.fromRaw(value, defined, pin.state_handle.tier));
    }

    fn pulseClock(self: *RamHarness) !void {
        try self.drive(self.clk, 0, 1);
        try self.drive(self.clk, 1, 1);
    }

    fn cell(self: *const RamHarness, index: usize) BitVecState {
        const cells = memoryCells(self.ram).?;
        return .{ .value = cells.values[index], .defined = cells.defined[index], .width = self.ram.state_handle.tier };
    }

    fn expectAllUndefined(self: *const RamHarness) !void {
        for (memoryCells(self.ram).?.defined) |defined| try std.testing.expectEqual(@as(u64, 0), defined);
    }
};

test "ram: writes only on defined-low to defined-high" {
    var h = try RamHarness.init(8, 2, 1);
    defer h.deinit();
    try h.drive(h.we, 1, 1);
    try h.drive(h.addr, 1, 0b11);
    try h.drive(h.din, 0xAB, 0xFF);

    // clk undefined -> high is not an edge.
    try h.drive(h.clk, 1, 1);
    try h.expectAllUndefined();

    // A defined low -> high transition commits the write.
    try h.pulseClock();
    try std.testing.expect(h.cell(1).equals(BitVecState.fromRaw(0xAB, 0xFF, 8)));
    try std.testing.expect(h.circuit.readState(h.ram.state_handle).equals(BitVecState.fromRaw(0xAB, 0xFF, 8)));
}

test "ram: requires we high and fully defined addr" {
    var h = try RamHarness.init(8, 2, 1);
    defer h.deinit();
    try h.drive(h.addr, 1, 0b11);
    try h.drive(h.din, 0xAB, 0xFF);

    try h.drive(h.we, 0, 1);
    try h.pulseClock();
    try h.expectAllUndefined();

    try h.drive(h.we, 0, 0);
    try h.pulseClock();
    try h.expectAllUndefined();

    try h.drive(h.we, 1, 1);
    try h.drive(h.addr, 1, 0b01);
    try h.pulseClock();
    try h.expectAllUndefined();
}

test "ram: same-step din is captured" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    // One input drives both clk and din, so the ram is recalculated twice
    // in the step where x rises and the din commit is same-timestamp.
    const x = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const we = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const ram = try circuit.createComponent(try ramKind(1), 1);
    try circuit.connect(x.port(OUT_PORT_NAME), ram.port(CLK_PORT_NAME));
    try circuit.connect(x.port(OUT_PORT_NAME), ram.port(DIN_PORT_NAME));
    try circuit.connect(we.port(OUT_PORT_NAME), ram.port(WE_PORT_NAME));
    try circuit.connect(addr.port(OUT_PORT_NAME), ram.port(ADDR_PORT_NAME));

    try circuit.propagateEvent(we, BitVecState.fromRaw(1, 1, 1));
    try circuit.propagateEvent(addr, BitVecState.fromRaw(0, 1, 1));
    try circuit.propagateEvent(x, BitVecState.fromRaw(0, 1, 1));
    try std.testing.expectEqual(@as(u64, 0), memoryCells(ram).?.defined[0]);

    try circuit.propagateEvent(x, BitVecState.fromRaw(1, 1, 1));
    try std.testing.expectEqual(@as(u64, 1), memoryCells(ram).?.values[0]);
    try std.testing.expectEqual(@as(u64, 1), memoryCells(ram).?.defined[0]);
}

test "ram: no double fire when clk and din change together" {
    var circuit = try Circuit.init();
    defer circuit.deinit();

    const x = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const we = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 1);
    const ram = try circuit.createComponent(try ramKind(1), 1);
    try circuit.connect(x.port(OUT_PORT_NAME), ram.port(CLK_PORT_NAME));
    try circuit.connect(x.port(OUT_PORT_NAME), ram.port(DIN_PORT_NAME));
    try circuit.connect(we.port(OUT_PORT_NAME), ram.port(WE_PORT_NAME));
    try circuit.connect(addr.port(OUT_PORT_NAME), ram.port(ADDR_PORT_NAME));

    try circuit.propagateEvent(we, BitVecState.fromRaw(1, 1, 1));
    try circuit.propagateEvent(addr, BitVecState.fromRaw(0, 1, 1));
    try circuit.propagateEvent(x, BitVecState.fromRaw(0, 1, 1));
    try circuit.propagateEvent(x, BitVecState.fromRaw(1, 1, 1));

    // The first of the two recalcs consumed the edge; prev_clk already
    // equals the committed clk level.
    try std.testing.expect(ram.kind.memory.prev_clk.equals(circuit.readState(x.state_handle)));
    try std.testing.expectEqual(@as(u64, 1), memoryCells(ram).?.values[0]);

    // Every later recalc while clk stays high sees prev == now.
    try circuit.propagateEvent(we, BitVecState.fromRaw(0, 1, 1));
    try circuit.propagateEvent(we, BitVecState.fromRaw(1, 1, 1));
    try std.testing.expectEqual(@as(u64, 1), memoryCells(ram).?.values[0]);
    try std.testing.expectEqual(@as(u64, 1), memoryCells(ram).?.defined[0]);
    try std.testing.expectEqual(@as(u64, 0), memoryCells(ram).?.defined[1]);
}

test "ram: level changes while clk high do not write" {
    var h = try RamHarness.init(8, 2, 1);
    defer h.deinit();
    try h.drive(h.addr, 2, 0b11);
    try h.drive(h.din, 0x5A, 0xFF);

    try h.drive(h.we, 0, 1);
    try h.pulseClock();
    try h.expectAllUndefined();

    // we rises while clk is already high: no edge, no write.
    try h.drive(h.we, 1, 1);
    try h.expectAllUndefined();

    try h.pulseClock();
    try std.testing.expect(h.cell(2).equals(BitVecState.fromRaw(0x5A, 0xFF, 8)));
}

test "ram: partial-X din stored as-is" {
    var h = try RamHarness.init(8, 2, 1);
    defer h.deinit();
    try h.drive(h.we, 1, 1);
    try h.drive(h.addr, 3, 0b11);
    try h.drive(h.din, 0b1010, 0b1111_0000);
    try h.pulseClock();

    const cells = memoryCells(h.ram).?;
    try std.testing.expectEqual(@as(u64, 0xF0), cells.defined[3]);
    try std.testing.expectEqual(@as(u64, 0x00), cells.values[3]);
    try std.testing.expect(h.circuit.readState(h.ram.state_handle).equals(BitVecState.fromRaw(0x00, 0xF0, 8)));
}

test "ram: width-agnostic we/clk bit test" {
    var h = try RamHarness.init(8, 2, 4);
    defer h.deinit();
    try h.drive(h.addr, 0, 0b11);
    try h.drive(h.din, 0x11, 0xFF);

    // Bit 0 of a width-4 we decides; the upper bits are ignored.
    try h.drive(h.we, 0b1110, 0xF);
    try h.pulseClock();
    try h.expectAllUndefined();

    try h.drive(h.we, 0b0001, 0xF);
    try h.pulseClock();
    try std.testing.expect(h.cell(0).equals(BitVecState.fromRaw(0x11, 0xFF, 8)));
}

// ----------------------------------------------------------------------------
// Host memory hooks.
// ----------------------------------------------------------------------------

const RomHarness = struct {
    circuit: Circuit,
    addr: *Component,
    rom: *Component,
    out: *Component,

    /// A rom [8, 4] fed by a width-4 input pin and driving an output pin.
    fn init() !RomHarness {
        var circuit = try Circuit.init();
        errdefer circuit.deinit();
        const addr = try circuit.createComponent(.{ .input_pin_gate = .{} }, 4);
        const rom = try circuit.createComponent(try romKind(4), 8);
        const out = try circuit.createComponent(.{ .output_pin = .{} }, 8);
        try circuit.connect(addr.port(OUT_PORT_NAME), rom.port(ADDR_PORT_NAME));
        try circuit.connect(rom.port(OUT_PORT_NAME), out.port(OUTPUT_PIN_IN_PORT_NAME));
        return .{ .circuit = circuit, .addr = addr, .rom = rom, .out = out };
    }

    fn deinit(self: *RomHarness) void {
        self.circuit.deinit();
    }

    fn present(self: *RomHarness, address: u64) !void {
        try self.circuit.propagateEvent(self.addr, BitVecState.fromRaw(address, 0xF, 4));
    }

    fn outState(self: *const RomHarness) BitVecState {
        return self.circuit.readState(self.out.state_handle);
    }
};

// Bytes 0..15 as a full [8, 4] image.
const identity_image = blk: {
    var image: [16]u8 = undefined;
    for (&image, 0..) |*byte, i| byte.* = @intCast(i);
    break :blk image;
};

test "memory: host write to presented address resyncs out" {
    var h = try RomHarness.init();
    defer h.deinit();
    try h.present(2);
    try std.testing.expect(h.outState().equals(BitVecState.undefined_(8)));

    const before = h.circuit.current_time;
    try h.circuit.memoryWriteWord(h.rom, 2, BitVecState.fromRaw(0x5A, 0xFF, 8));
    try std.testing.expect(h.circuit.readState(h.rom.state_handle).equals(BitVecState.fromRaw(0x5A, 0xFF, 8)));
    try std.testing.expect(h.outState().equals(BitVecState.fromRaw(0x5A, 0xFF, 8)));
    try std.testing.expectEqual(before + PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY, h.circuit.current_time);
}

test "memory: no-op refresh does not bump current_time" {
    var h = try RomHarness.init();
    defer h.deinit();
    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try h.present(2);
    const before = h.circuit.current_time;

    // A cell that is not presented.
    try h.circuit.memoryWriteWord(h.rom, 7, BitVecState.fromRaw(0x77, 0xFF, 8));
    try std.testing.expectEqual(before, h.circuit.current_time);
    // An image whose presented word is unchanged.
    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try std.testing.expectEqual(before, h.circuit.current_time);
    // The presented cell rewritten with its current value.
    try h.circuit.memoryWriteWord(h.rom, 2, BitVecState.fromRaw(2, 0xFF, 8));
    try std.testing.expectEqual(before, h.circuit.current_time);

    try std.testing.expect(h.circuit.event_queue.peek() == null);
    try std.testing.expect(h.outState().equals(BitVecState.fromRaw(2, 0xFF, 8)));
}

test "memory: load image replaces all cells and resyncs" {
    var h = try RomHarness.init();
    defer h.deinit();
    try std.testing.expectEqual(@as(usize, 16), try h.circuit.memoryLoadImage(h.rom, &identity_image));
    try h.present(9);
    try std.testing.expect(h.outState().equals(BitVecState.fromRaw(9, 0xFF, 8)));

    const before = h.circuit.current_time;
    try std.testing.expectEqual(@as(usize, 4), try h.circuit.memoryLoadImage(h.rom, identity_image[0..4]));
    const cells = memoryCells(h.rom).?;
    for (cells.defined[0..4]) |defined| try std.testing.expectEqual(@as(u64, 0xFF), defined);
    for (cells.defined[4..]) |defined| try std.testing.expectEqual(@as(u64, 0), defined);
    try std.testing.expect(h.outState().equals(BitVecState.undefined_(8)));
    try std.testing.expectEqual(before + PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY, h.circuit.current_time);

    // An empty image is a clear.
    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try std.testing.expectEqual(@as(usize, 0), try h.circuit.memoryLoadImage(h.rom, &.{}));
    for (cells.defined) |defined| try std.testing.expectEqual(@as(u64, 0), defined);
}

test "memory: failed load leaves cells untouched" {
    var h = try RomHarness.init();
    defer h.deinit();
    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try h.present(3);
    const before = h.circuit.current_time;

    const oversized = [_]u8{0xAA} ** 17;
    try std.testing.expectError(error.TooManyWords, h.circuit.memoryLoadImage(h.rom, &oversized));
    const cells = memoryCells(h.rom).?;
    for (cells.values, cells.defined, 0..) |value, defined, i| {
        try std.testing.expectEqual(@as(u64, @intCast(i)), value);
        try std.testing.expectEqual(@as(u64, 0xFF), defined);
    }
    try std.testing.expectEqual(before, h.circuit.current_time);
    try std.testing.expect(h.outState().equals(BitVecState.fromRaw(3, 0xFF, 8)));
}

test "memory: store writes value & defined" {
    var h = try RomHarness.init();
    defer h.deinit();
    try h.circuit.memoryWriteWord(h.rom, 1, BitVecState.fromRaw(0x5A, 0xFF, 8));
    try h.circuit.memoryWriteWord(h.rom, 2, BitVecState.fromRaw(0xFF, 0x0F, 8));

    var buf: [16]u8 = undefined;
    try std.testing.expectEqual(@as(usize, 16), try h.circuit.memoryStoreImage(h.rom, &buf));
    try std.testing.expectEqual(@as(u8, 0x00), buf[0]);
    try std.testing.expectEqual(@as(u8, 0x5A), buf[1]);
    try std.testing.expectEqual(@as(u8, 0x0F), buf[2]);

    var short: [15]u8 = undefined;
    try std.testing.expectError(error.BufferTooSmall, h.circuit.memoryStoreImage(h.rom, &short));
}

test "memory: clear undefines every cell" {
    var h = try RomHarness.init();
    defer h.deinit();
    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try h.present(9);
    const before = h.circuit.current_time;

    try h.circuit.memoryClear(h.rom);
    const cells = memoryCells(h.rom).?;
    for (cells.values, cells.defined) |value, defined| {
        try std.testing.expectEqual(@as(u64, 0), value);
        try std.testing.expectEqual(@as(u64, 0), defined);
    }
    try std.testing.expect(h.outState().equals(BitVecState.undefined_(8)));
    try std.testing.expectEqual(before + PROPAGATION_DELAY + WIRE_PROPAGATION_DELAY, h.circuit.current_time);
}

test "memory: hooks reject non-memory and out-of-range" {
    var h = try RomHarness.init();
    defer h.deinit();
    const wire = try h.circuit.createComponent(.{ .wire = .{} }, 8);
    var buf: [16]u8 = undefined;

    try std.testing.expectError(error.NotAMemory, h.circuit.memoryWriteWord(wire, 0, BitVecState.fromRaw(1, 0xFF, 8)));
    try std.testing.expectError(error.NotAMemory, h.circuit.memoryClear(wire));
    try std.testing.expectError(error.NotAMemory, h.circuit.memoryLoadImage(wire, &identity_image));
    try std.testing.expectError(error.NotAMemory, h.circuit.memoryStoreImage(wire, &buf));

    _ = try h.circuit.memoryLoadImage(h.rom, &identity_image);
    try std.testing.expectError(error.AddressOutOfRange, h.circuit.memoryWriteWord(h.rom, 16, BitVecState.fromRaw(1, 0xFF, 8)));
    const cells = memoryCells(h.rom).?;
    for (cells.values, 0..) |value, i| try std.testing.expectEqual(@as(u64, @intCast(i)), value);
}
