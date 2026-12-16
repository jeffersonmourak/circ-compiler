const std = @import("std");
const compiled = @import("compiled.zig");
const engine = @import("circuit.zig");
const memory = @import("memory.zig");
const interpreter = @import("interpreter.zig");
// The compiled engine (`compiled` already names the legacy emit module).
const chip = @import("compiled");

// In the old pipeline, compiled.zig does not export `is_prebuilt_runtime`.
// For the pre-built WASM, we will provide a dummy compiled.zig that exports it.
const is_prebuilt = @hasDecl(compiled, "is_prebuilt_runtime");

pub var topo_ptr: ?[*]const u8 = null;
pub var topo_len: u32 = 0;

var runtime_circuit: engine.Circuit = undefined;
var runtime_initialized: bool = false;

// ---------------------------------------------------------------------------
// The compiled engine. A host that wants it copies the artifact's
// `circ.program.v0` section (a CHIP program) through `program_alloc`, calls
// `selectEngine(1, strict)`, and then `init` as usual. Every other export
// keeps its meaning and its status codes; only the engine behind it changes.
// The event engine stays the default and is the one that models time.
// ---------------------------------------------------------------------------

const EngineKind = enum(i32) { event = 0, compiled = 1 };

var program_ptr: ?[*]const u8 = null;
var program_len: u32 = 0;
var engine_kind: EngineKind = .event;
var engine_strict: bool = true;
var machine: chip.Machine = undefined;
/// Nodes the host can address: the same count under either engine.
var node_count: usize = 0;

fn program_alloc_impl(len: i32) callconv(.c) i32 {
    if (len < 0) return -1;
    const buf = memory.allocator.alloc(u8, @intCast(len)) catch return -1;
    program_ptr = buf.ptr;
    program_len = @intCast(len);
    return @intCast(@intFromPtr(buf.ptr));
}

/// Choose the engine `init` builds: 0 the event engine, 1 the compiled one.
/// `strict` matters to the compiled engine alone: non-zero makes a ram race
/// or a loop that does not settle fail the step; zero records a warning and
/// continues with the affected values undefined. Returns 0; -1 after `init`
/// or for an unknown engine; -2 when the compiled engine is asked for and no
/// program was loaded.
fn selectEngine_impl(kind: i32, strict: i32) callconv(.c) i32 {
    if (runtime_initialized) return -1;
    switch (kind) {
        0 => engine_kind = .event,
        1 => {
            if (program_ptr == null) return -2;
            engine_kind = .compiled;
        },
        else => return -1,
    }
    engine_strict = strict != 0;
    return 0;
}

/// The engine in use: 0 event, 1 compiled.
fn getEngine_impl() callconv(.c) i32 {
    return @intFromEnum(engine_kind);
}

/// How many faults the compiled engine has to report: under strict, 1 once
/// a step has failed; otherwise one per place warned about. Always 0 on the
/// event engine.
fn engineFaultCount_impl() callconv(.c) i32 {
    if (!runtime_initialized or engine_kind != .compiled) return 0;
    if (machine.fault != null) return 1;
    return @intCast(machine.warnings.items.len);
}

/// Fault `index`, packed: kind in bits 56..63 (1 a ram race, 2 a loop that
/// did not settle), the loop's gate count in bits 32..55, and the node id of
/// the ram, or of a gate inside the loop, in bits 0..31. -1 out of range.
fn engineFault_impl(index: i32) callconv(.c) i64 {
    if (index < 0 or index >= engineFaultCount_impl()) return -1;
    const fault = machine.fault orelse machine.warnings.items[@intCast(index)];
    return (@as(i64, @intFromEnum(fault.kind)) << 56) | (@as(i64, @min(fault.size, 0xFF_FFFF)) << 32) | @as(i64, fault.comp);
}

fn machineStep(result: chip.machine.Error!void) bool {
    result catch |err| switch (err) {
        // A strict fault traps like an exhausted settle budget, so a host
        // that ignores status codes cannot read on unaware.
        error.Fault => @trap(),
        error.OutOfMemory => return false,
    };
    return true;
}

fn machineMemory(component_id: i32) ?u32 {
    if (!runtime_initialized or component_id < 0) return null;
    const id: u32 = @intCast(component_id);
    if (id >= node_count) return null;
    return machine.memoryIndex(id);
}

/// Per-memory staging buffer for `memBuffer`/`memLoad`/`memStore`, indexed
/// by node position. Allocated once per memory on first `memBuffer` call
/// and reused forever: `memory.allocator` is an arena, so a fresh buffer
/// per call would grow linear memory without bound.
var mem_staging: []?[]u8 = &.{};

fn topology_alloc_impl(len: i32) callconv(.c) i32 {
    const buf = memory.allocator.alloc(u8, @intCast(len)) catch return -1;
    topo_ptr = buf.ptr;
    topo_len = @intCast(len);
    return @intCast(@intFromPtr(buf.ptr));
}

fn init_impl() callconv(.c) void {
    if (runtime_initialized) return;
    if (engine_kind == .compiled) {
        const bytes = (program_ptr orelse return)[0..program_len];
        const program = chip.program.decode(memory.allocator, bytes) catch return;
        machine = chip.Machine.init(memory.allocator, program, engine_strict) catch return;
        node_count = program.componentCount();
        mem_staging = memory.allocator.alloc(?[]u8, node_count) catch return;
        @memset(mem_staging, null);
        runtime_initialized = true;
        return;
    }
    runtime_circuit = engine.Circuit.init() catch return;

    if (topo_ptr) |ptr| {
        interpreter.initFromTopology(&runtime_circuit, ptr[0..topo_len]) catch {
            runtime_circuit.deinit();
            return;
        };
    }

    mem_staging = memory.allocator.alloc(?[]u8, runtime_circuit.nodes.items.len) catch {
        runtime_circuit.deinit();
        return;
    };
    @memset(mem_staging, null);
    node_count = runtime_circuit.nodes.items.len;

    runtime_initialized = true;
}

// ---------------------------------------------------------------------------
// Memory exports. Ids address nodes by position exactly like setPin. Every
// mutator returns a status: 0 ok; -1 uninitialised, bad id, or not a memory;
// -2 image length is not a whole number of words; -3 a word has bits at or
// above the data width; -4 more words than the memory holds; -5 len exceeds
// the staging buffer; -6 memBuffer was never called; -7 address out of
// range. init() swallows its own errors, so these codes are the host's one
// diagnostic.
// ---------------------------------------------------------------------------

fn memNode(component_id: i32) ?*engine.Component {
    if (!runtime_initialized or component_id < 0) return null;
    const id: u32 = @intCast(component_id);
    if (id >= runtime_circuit.nodes.items.len) return null;
    const comp = runtime_circuit.nodes.items[id];
    if (comp.kind != .memory) return null;
    return comp;
}

fn imageStatus(err: anyerror) i32 {
    if (err == error.NoSettle) @trap();
    return switch (err) {
        error.LengthNotWordMultiple => -2,
        error.WordExceedsWidth => -3,
        error.TooManyWords => -4,
        else => -1,
    };
}

fn getMemInfo_impl(component_id: i32) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const mem = machine.program.mems[machineMemory(component_id) orelse return -1];
        const kind: i32 = interpreter.memKindByte(if (mem.ram) .ram else .rom);
        return (kind << 16) | (@as(i32, mem.width) << 8) | mem.addr_width;
    }
    const comp = memNode(component_id) orelse return -1;
    const kind: i32 = interpreter.memKindByte(comp.kind.memory.mode);
    const data_width: i32 = comp.state_handle.tier;
    const addr_width: i32 = comp.kind.memory.cells.addr_width;
    return (kind << 16) | (data_width << 8) | addr_width;
}

fn memBuffer_impl(component_id: i32) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const mem = machine.program.mems[machineMemory(component_id) orelse return -1];
        const slot = &mem_staging[@intCast(component_id)];
        if (slot.* == null) {
            slot.* = memory.allocator.alloc(u8, engine.memimage.maxImageSize(mem.width, mem.addr_width)) catch return -1;
        }
        return @intCast(@intFromPtr(slot.*.?.ptr));
    }
    const comp = memNode(component_id) orelse return -1;
    const id: usize = @intCast(component_id);
    if (mem_staging[id] == null) {
        const size = engine.memimage.maxImageSize(comp.state_handle.tier, comp.kind.memory.cells.addr_width);
        mem_staging[id] = memory.allocator.alloc(u8, size) catch return -1;
    }
    return @intCast(@intFromPtr(mem_staging[id].?.ptr));
}

fn memLoad_impl(component_id: i32, len: i32) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const index = machineMemory(component_id) orelse return -1;
        if (machine.fault != null) @trap();
        const staging = mem_staging[@intCast(component_id)] orelse return -6;
        if (len < 0 or @as(usize, @intCast(len)) > staging.len) return -5;
        const mem = machine.program.mems[index];
        const cells = &machine.mems[index];
        _ = engine.memimage.decode(staging[0..@intCast(len)], mem.width, mem.addr_width, cells.values, cells.defined) catch |err| return imageStatus(err);
        return if (machineStep(machine.memoryChanged(index))) 0 else -1;
    }
    const comp = memNode(component_id) orelse return -1;
    const staging = mem_staging[@intCast(component_id)] orelse return -6;
    if (len < 0) return -5;
    const n: usize = @intCast(len);
    if (n > staging.len) return -5;
    _ = runtime_circuit.memoryLoadImage(comp, staging[0..n]) catch |err| return imageStatus(err);
    return 0;
}

fn memStore_impl(component_id: i32) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const index = machineMemory(component_id) orelse return -1;
        if (machine.fault != null) return -1;
        const staging = mem_staging[@intCast(component_id)] orelse return -6;
        const cells = &machine.mems[index];
        return @intCast(engine.memimage.encode(cells.values, cells.defined, machine.program.mems[index].width, staging));
    }
    if (runtime_initialized and runtime_circuit.settle_failed) return -1;
    const comp = memNode(component_id) orelse return -1;
    const staging = mem_staging[@intCast(component_id)] orelse return -6;
    const written = runtime_circuit.memoryStoreImage(comp, staging) catch return -1;
    return @intCast(written);
}

fn memClear_impl(component_id: i32) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const index = machineMemory(component_id) orelse return -1;
        if (machine.fault != null) @trap();
        @memset(machine.mems[index].values, 0);
        @memset(machine.mems[index].defined, 0);
        return if (machineStep(machine.memoryChanged(index))) 0 else -1;
    }
    const comp = memNode(component_id) orelse return -1;
    runtime_circuit.memoryClear(comp) catch |err| return imageStatus(err);
    return 0;
}

fn setMemWord_impl(component_id: i32, addr: i32, value: i64, defined: i64) callconv(.c) i32 {
    if (engine_kind == .compiled) {
        const index = machineMemory(component_id) orelse return -1;
        const cells = &machine.mems[index];
        if (addr < 0 or @as(usize, @intCast(addr)) >= cells.values.len) return -7;
        if (machine.fault != null) @trap();
        const mask = chip.program.widthMask(machine.program.mems[index].width);
        const d: u64 = @as(u64, @bitCast(defined)) & mask;
        cells.defined[@intCast(addr)] = d;
        cells.values[@intCast(addr)] = @as(u64, @bitCast(value)) & d;
        return if (machineStep(machine.memoryChanged(index))) 0 else -1;
    }
    const comp = memNode(component_id) orelse return -1;
    if (addr < 0) return -7;
    const index: usize = @intCast(addr);
    if (index >= comp.kind.memory.cells.wordCount()) return -7;
    const state = engine.BitVecState.fromRaw(@bitCast(value), @bitCast(defined), comp.state_handle.tier);
    runtime_circuit.memoryWriteWord(comp, index, state) catch |err| return switch (err) {
        error.NoSettle => @trap(),
        error.AddressOutOfRange => -7,
        else => -1,
    };
    return 0;
}

fn machineCell(component_id: i32, addr: i32) ?usize {
    const index = machineMemory(component_id) orelse return null;
    if (machine.fault != null or addr < 0) return null;
    if (@as(usize, @intCast(addr)) >= machine.mems[index].values.len) return null;
    return index;
}

fn getMemValue_impl(component_id: i32, addr: i32) callconv(.c) i64 {
    if (engine_kind == .compiled) {
        const index = machineCell(component_id, addr) orelse return 0;
        return @bitCast(machine.mems[index].values[@intCast(addr)]);
    }
    if (runtime_initialized and runtime_circuit.settle_failed) return 0;
    const comp = memNode(component_id) orelse return 0;
    const cells = engine.memoryCells(comp) orelse return 0;
    if (addr < 0) return 0;
    const index: usize = @intCast(addr);
    if (index >= cells.wordCount()) return 0;
    return @bitCast(cells.values[index]);
}

fn getMemDefined_impl(component_id: i32, addr: i32) callconv(.c) i64 {
    if (engine_kind == .compiled) {
        const index = machineCell(component_id, addr) orelse return 0;
        return @bitCast(machine.mems[index].defined[@intCast(addr)]);
    }
    if (runtime_initialized and runtime_circuit.settle_failed) return 0;
    const comp = memNode(component_id) orelse return 0;
    const cells = engine.memoryCells(comp) orelse return 0;
    if (addr < 0) return 0;
    const index: usize = @intCast(addr);
    if (index >= cells.wordCount()) return 0;
    return @bitCast(cells.defined[index]);
}

fn run_impl() callconv(.c) void {
    if (!runtime_initialized) return;
    if (engine_kind == .compiled) {
        _ = machineStep(machine.run());
        return;
    }
    runtime_circuit.propagate() catch |err| {
        if (err == error.NoSettle) @trap();
        return;
    };
}

/// Additive status query: -1 before init, 0 usable, 1 settle budget exhausted.
/// The void drive/run ABI traps on exhaustion so older hosts cannot ignore it.
fn getSimulationStatus_impl() callconv(.c) i32 {
    if (!runtime_initialized) return -1;
    if (engine_kind == .compiled) return if (machine.fault != null) 1 else 0;
    return if (runtime_circuit.settle_failed) 1 else 0;
}

/// Status of a `setPin`: 0 driven; -1 uninitialised, bad id, or not an input
/// pin; -8 the pin has a driver. A sub-circuit's input pin is a name for the
/// signal that drives it, so the host cannot set it: the engine folds it into
/// that driver, and a write would overwrite the driver's own output.
const PIN_REFUSED: i32 = -1;
const PIN_DRIVEN: i32 = -8;

fn setPin_impl(component_id: i32, value: i64, defined: i64) callconv(.c) i32 {
    if (!runtime_initialized or component_id < 0) return PIN_REFUSED;
    const id: u32 = @intCast(component_id);
    if (id >= node_count) return PIN_REFUSED;
    if (engine_kind == .compiled) {
        if ((machine.program.flags[id] & chip.program.FLAG_INPUT) == 0) return PIN_REFUSED;
        if (!machine.settable(id)) return PIN_DRIVEN;
        return if (machineStep(machine.drive(id, @bitCast(value), @bitCast(defined)))) 0 else PIN_REFUSED;
    }

    const comp = runtime_circuit.nodes.items[id];
    if (comp.kind != .input_pin_gate) return PIN_REFUSED;
    if (engine.Circuit.isDrivenPin(comp)) return PIN_DRIVEN;

    const width = comp.state_handle.tier;
    const state = engine.BitVecState.fromRaw(@bitCast(value), @bitCast(defined), width);
    runtime_circuit.propagateEvent(comp, state) catch |err| {
        if (err == error.NoSettle) @trap();
        return PIN_REFUSED;
    };
    return 0;
}

fn getOutputValue_impl(component_id: i32) callconv(.c) i64 {
    if (!runtime_initialized or component_id < 0) return 0;
    const id: u32 = @intCast(component_id);
    if (id >= node_count) return 0;
    // A failed engine reads as undefined, whichever engine it is.
    if (engine_kind == .compiled) return if (machine.fault != null) 0 else @bitCast(machine.read(id).value);

    const comp = runtime_circuit.nodes.items[id];
    return @bitCast(runtime_circuit.readState(comp.state_handle).value);
}

fn getOutputDefined_impl(component_id: i32) callconv(.c) i64 {
    if (!runtime_initialized or component_id < 0) return 0;
    const id: u32 = @intCast(component_id);
    if (id >= node_count) return 0;
    if (engine_kind == .compiled) return if (machine.fault != null) 0 else @bitCast(machine.read(id).defined);

    const comp = runtime_circuit.nodes.items[id];
    return @bitCast(runtime_circuit.readState(comp.state_handle).defined);
}

/// Buffer for `outputBuffer`/`storeOutputs`: one `(value, defined)` pair of
/// u64 per node, in node order. Allocated once on the first `outputBuffer`
/// call and reused forever, for the reason `mem_staging` gives.
var output_staging: ?[]u64 = null;

/// Pointer to the bulk output buffer (16 bytes per node), or -1 before init
/// or when the allocation fails.
fn outputBuffer_impl() callconv(.c) i32 {
    if (!runtime_initialized) return -1;
    if (output_staging == null) {
        output_staging = memory.allocator.alloc(u64, node_count * 2) catch return -1;
    }
    return @intCast(@intFromPtr(output_staging.?.ptr));
}

/// Write every node's output into the bulk buffer: what `getOutputValue(i)`
/// and `getOutputDefined(i)` return, at words `2 * i` and `2 * i + 1`. Returns
/// the node count; -1 before init; -6 when `outputBuffer` was never called.
/// One call for a host that draws the whole circuit, in place of two per node.
fn storeOutputs_impl() callconv(.c) i32 {
    if (!runtime_initialized) return -1;
    const staging = output_staging orelse return -6;
    if (engine_kind == .compiled) {
        const failed = machine.fault != null;
        for (machine.program.slot_of, 0..) |slot, i| {
            staging[2 * i] = if (failed) 0 else machine.v[slot];
            staging[2 * i + 1] = if (failed) 0 else machine.d[slot];
        }
        return @intCast(node_count);
    }
    for (runtime_circuit.nodes.items, 0..) |comp, i| {
        const state = runtime_circuit.readState(comp.state_handle);
        staging[2 * i] = state.value;
        staging[2 * i + 1] = state.defined;
    }
    return @intCast(runtime_circuit.nodes.items.len);
}

comptime {
    if (is_prebuilt) {
        @export(&topology_alloc_impl, .{ .name = "topology_alloc", .linkage = .strong });
        @export(&init_impl, .{ .name = "init", .linkage = .strong });
        @export(&program_alloc_impl, .{ .name = "program_alloc", .linkage = .strong });
        @export(&selectEngine_impl, .{ .name = "selectEngine", .linkage = .strong });
        @export(&getEngine_impl, .{ .name = "getEngine", .linkage = .strong });
        @export(&engineFaultCount_impl, .{ .name = "engineFaultCount", .linkage = .strong });
        @export(&engineFault_impl, .{ .name = "engineFault", .linkage = .strong });
        @export(&run_impl, .{ .name = "run", .linkage = .strong });
        @export(&getSimulationStatus_impl, .{ .name = "getSimulationStatus", .linkage = .strong });
        @export(&setPin_impl, .{ .name = "setPin", .linkage = .strong });
        @export(&getOutputValue_impl, .{ .name = "getOutputValue", .linkage = .strong });
        @export(&getOutputDefined_impl, .{ .name = "getOutputDefined", .linkage = .strong });
        @export(&outputBuffer_impl, .{ .name = "outputBuffer", .linkage = .strong });
        @export(&storeOutputs_impl, .{ .name = "storeOutputs", .linkage = .strong });
        @export(&getMemInfo_impl, .{ .name = "getMemInfo", .linkage = .strong });
        @export(&memBuffer_impl, .{ .name = "memBuffer", .linkage = .strong });
        @export(&memLoad_impl, .{ .name = "memLoad", .linkage = .strong });
        @export(&memStore_impl, .{ .name = "memStore", .linkage = .strong });
        @export(&memClear_impl, .{ .name = "memClear", .linkage = .strong });
        @export(&setMemWord_impl, .{ .name = "setMemWord", .linkage = .strong });
        @export(&getMemValue_impl, .{ .name = "getMemValue", .linkage = .strong });
        @export(&getMemDefined_impl, .{ .name = "getMemDefined", .linkage = .strong });
    } else {
        // Old pipeline: compiled.zig defines the exports, so we just force its analysis.
        _ = compiled;
        @export(&topology_alloc_impl, .{ .name = "topology_alloc", .linkage = .strong });

        // Expose init wrapper if compiled.zig doesn't expose it? No, compiled.zig exposes init().
    }
}
