//! A sub-circuit boundary pin adds no delay: the same gates settle at the
//! same times whether they are written inline, wrapped in one module, or
//! wrapped in two nested modules. Each case drives the three variants under
//! `tests/fixtures/timing/` through one stimulus and compares every root
//! output's waveform, transition for transition and timestamp for timestamp.
const std = @import("std");
const scan_imports = @import("scan_imports");
const import_cycle = @import("import_cycle");
const resolve_bodies = @import("resolve_bodies");
const validator_run_project = @import("validator_run_project");
const diagnostics = @import("diagnostics");
const full_serializer = @import("full_serializer");
const engine_session = @import("engine_session");
const engine = @import("circuit");

const t = std.testing;

const Drive = struct { pin: []const u8, value: u1 };

/// One committed change of a root output.
const Edge = struct { time: engine.Timestamp, output: usize, value: u64, defined: u64 };

/// What one variant did: every root output edge in commit order, and the
/// engine's clock after each drive settled.
const Trace = struct {
    edges: []const Edge,
    settled_at: []const engine.Timestamp,
    final: []const engine.BitVecState,
};

// The engine's probe is a bare function pointer, so the recorder is a
// file-level slot. Tests in one binary run in sequence.
var recorder: ?*Recorder = null;

const Recorder = struct {
    alloc: std.mem.Allocator,
    outputs: []const *engine.Component,
    edges: std.ArrayList(Edge) = .{},

    fn onCommit(time: engine.Timestamp, component: *const engine.Component, state: engine.BitVecState) void {
        const self = recorder orelse return;
        for (self.outputs, 0..) |out, index| {
            if (out != component) continue;
            self.edges.append(self.alloc, .{
                .time = time,
                .output = index,
                .value = state.value & state.defined,
                .defined = state.defined,
            }) catch @panic("out of memory recording a waveform");
        }
    }
};

fn hasHardErrors(diags: []const diagnostics.Diagnostic) bool {
    for (diags) |d| {
        if (d.level == .err) return true;
    }
    return false;
}

/// Compile `root_path` the way `--sim` does and run `stimulus` against it.
/// `outputs` names the root outputs to record, in the order `Edge.output`
/// reports them, so variants that declare them alike compare index for index.
fn run(alloc: std.mem.Allocator, root_path: []const u8, outputs: []const []const u8, stimulus: []const Drive) !Trace {
    const scan_result = try scan_imports.scanProjectImports(alloc, root_path);
    if (hasHardErrors(scan_result.diagnostics.items)) return error.ScanFailed;
    const cycle_result = try import_cycle.analyzeImports(alloc, scan_result.file_paths, scan_result.import_table);
    if (hasHardErrors(cycle_result.diagnostics.items)) return error.CycleFailed;
    var resolver_diagnostics = diagnostics.initDiagnosticList();
    const project = try resolve_bodies.resolveBodies(
        alloc,
        scan_result.file_paths,
        scan_result.import_table,
        cycle_result.topo_order,
        &resolver_diagnostics,
    );
    if (hasHardErrors(resolver_diagnostics.items)) return error.UnexpectedResolverDiagnostics;
    const diags = try validator_run_project.run(alloc, &project);
    if (hasHardErrors(diags.items)) return error.ValidationFailed;
    const topology = try full_serializer.buildFromProject(alloc, &project);

    var circuit = try engine.Circuit.init();
    defer circuit.deinit();
    const session = try engine_session.Session.build(alloc, &circuit, topology);

    const watched = try alloc.alloc(*engine.Component, outputs.len);
    for (outputs, 0..) |name, index| {
        watched[index] = for (session.outputs) |pin| {
            if (std.mem.eql(u8, pin.name, name)) break session.nodeById(pin.component_id).?;
        } else return error.UnknownOutput;
    }

    var rec = Recorder{ .alloc = alloc, .outputs = watched };
    recorder = &rec;
    defer recorder = null;
    circuit.commit_probe = Recorder.onCommit;

    const settled_at = try alloc.alloc(engine.Timestamp, stimulus.len);
    for (stimulus, 0..) |drive, index| {
        const node = for (session.inputs) |pin| {
            if (std.mem.eql(u8, pin.name, drive.pin)) break session.nodeById(pin.component_id).?;
        } else return error.UnknownInput;
        try circuit.propagateEvent(node, .{ .value = drive.value, .defined = 1, .width = 1 });
        settled_at[index] = circuit.current_time;
    }

    const final = try alloc.alloc(engine.BitVecState, outputs.len);
    for (watched, 0..) |node, index| final[index] = circuit.readState(node.state_handle);
    return .{ .edges = rec.edges.items, .settled_at = settled_at, .final = final };
}

fn expectSameTrace(name: []const u8, reference: Trace, other: Trace) !void {
    errdefer std.debug.print("variant '{s}' differs from the inline circuit\n", .{name});
    try t.expectEqualSlices(engine.Timestamp, reference.settled_at, other.settled_at);
    try t.expectEqual(reference.edges.len, other.edges.len);
    for (reference.edges, other.edges, 0..) |a, b, index| {
        errdefer std.debug.print("edge {d}: inline t={d} out={d} value={d}/{d}; variant t={d} out={d} value={d}/{d}\n", .{
            index, a.time, a.output, a.value, a.defined, b.time, b.output, b.value, b.defined,
        });
        try t.expectEqual(a.time, b.time);
        try t.expectEqual(a.output, b.output);
        try t.expectEqual(a.value, b.value);
        try t.expectEqual(a.defined, b.defined);
    }
}

const Case = struct {
    inline_path: []const u8,
    one_path: []const u8,
    two_path: []const u8,
    outputs: []const []const u8,
    stimulus: []const Drive,
};

/// Runs the three variants and returns the inline trace once all three agree.
fn expectEquivalent(alloc: std.mem.Allocator, case: Case) !Trace {
    const reference = try run(alloc, case.inline_path, case.outputs, case.stimulus);
    try expectSameTrace("one module", reference, try run(alloc, case.one_path, case.outputs, case.stimulus));
    try expectSameTrace("two nested modules", reference, try run(alloc, case.two_path, case.outputs, case.stimulus));
    return reference;
}

fn countEdges(trace: Trace, output: usize, value: u64) usize {
    var n: usize = 0;
    for (trace.edges) |edge| {
        if (edge.output == output and edge.defined == 1 and edge.value == value) n += 1;
    }
    return n;
}

test "boundary timing: a combinational circuit settles alike inline and wrapped" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const trace = try expectEquivalent(arena.allocator(), .{
        .inline_path = "tests/fixtures/timing/comb_inline.circ",
        .one_path = "tests/fixtures/timing/comb_one.circ",
        .two_path = "tests/fixtures/timing/comb_two.circ",
        .outputs = &.{ "x", "g", "h" },
        .stimulus = &.{
            .{ .pin = "a", .value = 0 }, .{ .pin = "b", .value = 0 },
            .{ .pin = "a", .value = 1 }, .{ .pin = "b", .value = 1 },
            .{ .pin = "a", .value = 0 }, .{ .pin = "a", .value = 1 },
            .{ .pin = "b", .value = 0 }, .{ .pin = "a", .value = 0 },
        },
    });
    // The waveforms are not trivially equal. `a` rises twice: each rise
    // offers `g` a pulse one gate delay wide, which the gate swallows, and
    // offers `h` one three delays wide, which passes.
    try t.expectEqual(@as(usize, 0), countEdges(trace, 1, 1));
    try t.expectEqual(@as(usize, 2), countEdges(trace, 2, 1));
    try t.expect(countEdges(trace, 0, 1) >= 2);
    try t.expect(trace.final[0].equals(engine.BitVecState.low(1)));
}

test "boundary timing: a cross-coupled NOR latch settles alike inline and wrapped" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const trace = try expectEquivalent(arena.allocator(), .{
        .inline_path = "tests/fixtures/timing/latch_inline.circ",
        .one_path = "tests/fixtures/timing/latch_one.circ",
        .two_path = "tests/fixtures/timing/latch_two.circ",
        .outputs = &.{ "q", "qn" },
        .stimulus = &.{
            .{ .pin = "s", .value = 0 }, .{ .pin = "r", .value = 1 }, // reset
            .{ .pin = "r", .value = 0 }, // hold 0
            .{ .pin = "s", .value = 1 }, // set
            .{ .pin = "s", .value = 0 }, // hold 1
            .{ .pin = "r", .value = 1 }, // reset
            .{ .pin = "s", .value = 1 }, // both high: q and qn low
            .{ .pin = "r", .value = 0 }, // set wins
            .{ .pin = "s", .value = 0 }, // hold 1
        },
    });
    try t.expect(countEdges(trace, 0, 1) >= 2);
    try t.expect(countEdges(trace, 0, 0) >= 2);
    try t.expect(trace.final[0].equals(engine.BitVecState.high(1)));
    try t.expect(trace.final[1].equals(engine.BitVecState.low(1)));
}

test "boundary timing: a D flip-flop settles alike inline and wrapped" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const trace = try expectEquivalent(arena.allocator(), .{
        .inline_path = "tests/fixtures/timing/dff_inline.circ",
        .one_path = "tests/fixtures/timing/dff_one.circ",
        .two_path = "tests/fixtures/timing/dff_two.circ",
        .outputs = &.{ "q", "qn" },
        .stimulus = &.{
            .{ .pin = "clk", .value = 0 }, .{ .pin = "d", .value = 0 },
            .{ .pin = "clk", .value = 1 }, // q = 0
            .{ .pin = "d", .value = 1 }, // no edge: q holds
            .{ .pin = "clk", .value = 0 },
            .{ .pin = "clk", .value = 1 }, // q = 1
            .{ .pin = "d", .value = 0 }, // no edge: q holds
            .{ .pin = "clk", .value = 0 },
            .{ .pin = "d", .value = 1 }, .{ .pin = "d", .value = 0 }, // master follows, q holds
            .{ .pin = "clk", .value = 1 }, // q = 0
            .{ .pin = "clk", .value = 0 }, .{ .pin = "d", .value = 1 },
            .{ .pin = "clk", .value = 1 }, // q = 1
        },
    });
    // q changes only on a rising clock edge: low, high, low, high.
    try t.expectEqual(@as(usize, 2), countEdges(trace, 0, 1));
    try t.expectEqual(@as(usize, 2), countEdges(trace, 0, 0));
    try t.expect(trace.final[0].equals(engine.BitVecState.high(1)));
    try t.expect(trace.final[1].equals(engine.BitVecState.low(1)));
}

/// Resolve `root_path` and report whether the loop pass rejects it, then
/// build and settle it anyway, as a host with an unvalidated topology would.
fn expectRejectedButHarmless(alloc: std.mem.Allocator, root_path: []const u8) !void {
    const scan_result = try scan_imports.scanProjectImports(alloc, root_path);
    const cycle_result = try import_cycle.analyzeImports(alloc, scan_result.file_paths, scan_result.import_table);
    var resolver_diagnostics = diagnostics.initDiagnosticList();
    const project = try resolve_bodies.resolveBodies(
        alloc,
        scan_result.file_paths,
        scan_result.import_table,
        cycle_result.topo_order,
        &resolver_diagnostics,
    );
    const diags = try validator_run_project.run(alloc, &project);
    var loops: usize = 0;
    for (diags.items) |d| {
        if (d.code == .E008) loops += 1;
    }
    try t.expect(loops >= 1);

    const topology = try full_serializer.buildFromProject(alloc, &project);
    var circuit = try engine.Circuit.init();
    defer circuit.deinit();
    _ = try engine_session.Session.build(alloc, &circuit, topology);
    try circuit.propagate();
    try t.expect(!circuit.settle_failed);
}

test "boundary timing: a loop through pins and wires alone is rejected and cannot hang" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    // Two pass-through modules feeding each other: pins only.
    try expectRejectedButHarmless(arena.allocator(), "tests/fixtures/projects/E008_loop_through_subcircuit/root.circ");
    // A pass-through output fed back through a wire: pins and a wire.
    try expectRejectedButHarmless(arena.allocator(), "tests/fixtures/projects/E008_loop_through_bypass/root.circ");
}
