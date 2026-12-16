//! The compiled engine's proof: it runs beside the event engine and must
//! leave every signal at the value the event engine settles to, after every
//! step. The loop order inside the compiled engine is a heuristic, so this
//! test is what holds it to the event engine.
//!
//! Three corpora: the four SAP-1 programs, every fixture circuit that
//! compiles, and random input steps on both.
//!
//! The divergences the compiled engine is allowed are counted, never
//! ignored (DOCS/compiled-engine.md lists them):
//!
//! - a ram clock that races its data: the machine reports it, and the test
//!   then copies the event engine's cells across and goes on;
//! - a glitch pulse on a ram clock, which only the event engine sees: the
//!   cells differ with no report, and the test copies them across;
//! - a memory output the event engine leaves stale against its own cells,
//!   which the test makes it present again;
//! - a circuit the event engine itself gives up on.
//!
//! A signal that differs for any other reason fails the test.
const std = @import("std");
const scan_imports = @import("scan_imports");
const import_cycle = @import("import_cycle");
const resolve_bodies = @import("resolve_bodies");
const validator_run_project = @import("validator_run_project");
const diagnostics = @import("diagnostics");
const full_serializer = @import("full_serializer");
const full_format = @import("full_format");
const engine_session = @import("engine_session");
const compiled_session = @import("compiled_session");
const engine = @import("circuit");

const t = std.testing;

fn widthMask(width: u8) u64 {
    return if (width >= 64) ~@as(u64, 0) else (@as(u64, 1) << @intCast(width)) - 1;
}

fn hasHardErrors(diags: []const diagnostics.Diagnostic) bool {
    for (diags) |d| {
        if (d.level == .err) return true;
    }
    return false;
}

/// Compile `root_path` the way `--sim` does.
fn compile(alloc: std.mem.Allocator, root_path: []const u8) !full_format.FullTopology {
    const scan_result = try scan_imports.scanProjectImports(alloc, root_path);
    if (hasHardErrors(scan_result.diagnostics.items)) return error.DoesNotCompile;
    const cycle_result = try import_cycle.analyzeImports(alloc, scan_result.file_paths, scan_result.import_table);
    if (hasHardErrors(cycle_result.diagnostics.items)) return error.DoesNotCompile;
    var resolver_diagnostics = diagnostics.initDiagnosticList();
    const project = try resolve_bodies.resolveBodies(
        alloc,
        scan_result.file_paths,
        scan_result.import_table,
        cycle_result.topo_order,
        &resolver_diagnostics,
    );
    if (hasHardErrors(resolver_diagnostics.items)) return error.DoesNotCompile;
    const diags = try validator_run_project.run(alloc, &project);
    if (hasHardErrors(diags.items)) return error.DoesNotCompile;
    return full_serializer.buildFromProject(alloc, &project);
}

const Tally = struct {
    steps: u64 = 0,
    /// Steps on which the machine reported a ram race.
    races: u64 = 0,
    /// Steps on which the cells differed with no report.
    glitch_writes: u64 = 0,
    /// Steps after which an event-engine memory showed a word its cells
    /// no longer held.
    stale_reads: u64 = 0,
    /// Steps on which the compiled engine warned that a loop did not settle.
    unsettled: u64 = 0,
    /// True once the event engine ran out of its settle budget.
    event_gave_up: bool = false,

    fn add(self: *Tally, other: Tally) void {
        self.steps += other.steps;
        self.races += other.races;
        self.glitch_writes += other.glitch_writes;
        self.stale_reads += other.stale_reads;
        self.unsettled += other.unsettled;
    }
};

/// Both engines over one topology.
const Pair = struct {
    alloc: std.mem.Allocator,
    topology: full_format.FullTopology,
    circuit: *engine.Circuit,
    event: engine_session.Session,
    compiled: compiled_session.Session,
    tally: Tally = .{},
    races_seen: u64 = 0,

    fn init(alloc: std.mem.Allocator, topology: full_format.FullTopology) !Pair {
        const circuit = try alloc.create(engine.Circuit);
        circuit.* = try engine.Circuit.init();
        errdefer circuit.deinit();
        return .{
            .alloc = alloc,
            .topology = topology,
            .circuit = circuit,
            .event = try engine_session.Session.build(alloc, circuit, topology),
            // Lenient, so one race does not end the run: each is counted.
            .compiled = try compiled_session.Session.build(alloc, topology, false),
        };
    }

    fn deinit(self: *Pair) void {
        self.circuit.deinit();
    }

    /// Make the compiled engine's memories hold what the event engine's
    /// hold, nested ones included. True when any cell differed.
    fn copyCells(self: *Pair) !bool {
        var differed = false;
        for (self.topology.components, 0..) |comp, position| {
            if (comp.kind != .rom and comp.kind != .ram) continue;
            const theirs = engine.memoryCells(self.event.nodeById(comp.id).?).?;
            const index = self.compiled.machine.memoryIndex(@intCast(position)).?;
            const ours = &self.compiled.machine.mems[index];
            if (std.mem.eql(u64, theirs.values, ours.values) and std.mem.eql(u64, theirs.defined, ours.defined)) continue;
            differed = true;
            @memcpy(ours.values, theirs.values);
            @memcpy(ours.defined, theirs.defined);
            try self.compiled.machine.memoryChanged(index);
        }
        return differed;
    }

    /// The event engine can leave a memory's output stale against its own
    /// cells: two writes inside one step, the second while the first's
    /// output event is still queued, and the second's read is dropped as no
    /// change. Rewriting a cell with what it holds makes the engine present
    /// the output again. True when any memory was stale.
    fn healStaleReads(self: *Pair) !bool {
        var stale = false;
        for (self.topology.components) |comp| {
            if (comp.kind != .rom and comp.kind != .ram) continue;
            const node = self.event.nodeById(comp.id).?;
            if (self.circuit.readState(node.state_handle).equals(engine.memoryReadOut(self.circuit, node))) continue;
            stale = true;
            const cells = engine.memoryCells(node).?;
            try self.circuit.memoryWriteWord(node, 0, .{ .value = cells.values[0], .defined = cells.defined[0], .width = comp.width });
        }
        return stale;
    }

    /// Drive one pin on both engines and compare every signal. Returns false
    /// when the event engine gave up, which ends the run for this circuit.
    fn step(self: *Pair, pin: engine_session.PinRef, value: u64, defined: u64) !bool {
        const node = self.event.nodeById(pin.component_id).?;
        self.circuit.propagateEvent(node, .{ .value = value, .defined = defined, .width = pin.width }) catch |err| switch (err) {
            error.NoSettle => {
                self.tally.event_gave_up = true;
                return false;
            },
            else => return err,
        };
        try self.compiled.drive(pin, value, defined);
        self.tally.steps += 1;

        if (self.compiled.machine.loop_reports != 0) {
            self.tally.unsettled += 1;
            return false;
        }
        const raced = self.compiled.machine.race_reports != self.races_seen;
        self.races_seen = self.compiled.machine.race_reports;
        if (raced) self.tally.races += 1;
        // A reported race leaves cells undefined; a glitch write leaves them
        // stale with no report. Either way the event engine's cells win.
        if (try self.copyCells() and !raced) self.tally.glitch_writes += 1;
        self.races_seen = self.compiled.machine.race_reports;
        if (try self.healStaleReads()) self.tally.stale_reads += 1;

        var differing: usize = 0;
        for (self.topology.components, 0..) |comp, index| {
            const theirs = self.circuit.readState(self.event.nodeById(comp.id).?.state_handle);
            const ours = self.compiled.machine.read(@intCast(index));
            if (theirs.defined == ours.defined and (theirs.value & theirs.defined) == ours.value) continue;
            var place: std.ArrayList(u8) = .{};
            defer place.deinit(t.allocator);
            try self.compiled.writePlace(place.writer(t.allocator), @intCast(index));
            std.debug.print(
                "step {d} (set {s} {x}/{x}): '{s}' is {x}/{x} in the event engine and {x}/{x} in the compiled engine\n",
                .{ self.tally.steps, pin.name, value, defined, place.items, theirs.value & theirs.defined, theirs.defined, ours.value, ours.defined },
            );
            differing += 1;
            if (differing >= 12) break;
        }
        if (differing != 0) {
            return error.EnginesDiverge;
        }
        return true;
    }

    /// Run the `set` lines of a `.sim` script.
    fn script(self: *Pair, text: []const u8) !void {
        var lines = std.mem.splitScalar(u8, text, '\n');
        while (lines.next()) |line| {
            var words = std.mem.tokenizeScalar(u8, line, ' ');
            const verb = words.next() orelse continue;
            if (!std.mem.eql(u8, verb, "set")) continue;
            const pin = self.event.findInput(words.next().?).?;
            const value = try std.fmt.parseInt(u64, words.next().?, 0);
            if (!try self.step(pin, value, widthMask(pin.width))) return error.EventEngineGaveUp;
        }
    }

    /// Random single-input steps, one in eight of them partly undefined.
    fn fuzz(self: *Pair, random: std.Random, steps: usize) !void {
        if (self.event.inputs.len == 0) return;
        for (0..steps) |_| {
            const pin = self.event.inputs[random.uintLessThan(usize, self.event.inputs.len)];
            const mask = widthMask(pin.width);
            const defined = if (random.uintLessThan(u8, 8) == 0) random.int(u64) & mask else mask;
            if (!try self.step(pin, random.int(u64) & defined, defined)) return;
        }
    }
};

const SAP1 = "tests/fixtures/compiled/sap1/";

fn runProgram(name: []const u8, cycles: usize) !Tally {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    var pair = try Pair.init(alloc, try compile(alloc, SAP1 ++ "computer.circ"));
    defer pair.deinit();
    const path = try std.fmt.allocPrint(alloc, SAP1 ++ "programs/{s}.sim", .{name});
    try pair.script(try std.fs.cwd().readFileAlloc(alloc, path, 1 << 20));
    const clock = pair.event.findInput("clock").?;
    for (0..cycles) |_| {
        try t.expect(try pair.step(clock, 1, 1));
        try t.expect(try pair.step(clock, 0, 1));
    }
    return pair.tally;
}

test "the SAP-1 programs settle alike in both engines at every half cycle" {
    for ([_][]const u8{ "add", "fibonacci", "multiply", "count" }) |name| {
        const tally = try runProgram(name, 6000);
        // Loading and running a program is free of every allowed divergence.
        try t.expectEqual(@as(u64, 0), tally.races);
        try t.expectEqual(@as(u64, 0), tally.glitch_writes);
        try t.expectEqual(@as(u64, 0), tally.stale_reads);
        try t.expectEqual(@as(u64, 0), tally.unsettled);
        try t.expect(tally.steps > 12000);
    }
}

test "the SAP-1 settles alike under random input steps" {
    var total = Tally{};
    for ([_]u64{ 1, 2, 3 }) |seed| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        const alloc = arena.allocator();
        var pair = try Pair.init(alloc, try compile(alloc, SAP1 ++ "computer.circ"));
        defer pair.deinit();
        var prng = std.Random.DefaultPrng.init(seed);
        try pair.fuzz(prng.random(), 20000);
        try t.expect(!pair.tally.event_gave_up);
        total.add(pair.tally);
    }
    try t.expectEqual(@as(u64, 60000), total.steps);
    try t.expectEqual(@as(u64, 0), total.unsettled);
    // Random pokes at prog, write and the switches race the ram's clock
    // against its data about once in a hundred steps; each is reported.
    // The counts are exact for these seeds, so a change in either engine
    // that moves them is seen.
    try t.expectEqual(@as(u64, 610), total.races);
    try t.expectEqual(@as(u64, 0), total.glitch_writes);
    try t.expectEqual(@as(u64, 1), total.stale_reads);
}

fn collect(alloc: std.mem.Allocator, dir_path: []const u8, out: *std.ArrayList([]const u8)) !void {
    var dir = try std.fs.cwd().openDir(dir_path, .{ .iterate = true });
    defer dir.close();
    var walker = try dir.walk(alloc);
    defer walker.deinit();
    while (try walker.next()) |entry| {
        if (entry.kind != .file or !std.mem.endsWith(u8, entry.path, ".circ")) continue;
        try out.append(alloc, try std.fs.path.join(alloc, &.{ dir_path, entry.path }));
    }
}

test "every fixture circuit settles alike under random input steps" {
    var names_arena = std.heap.ArenaAllocator.init(t.allocator);
    defer names_arena.deinit();
    var paths: std.ArrayList([]const u8) = .{};
    for ([_][]const u8{ "tests/fixtures/circuits", "tests/fixtures/timing", "tests/fixtures/projects" }) |dir| {
        try collect(names_arena.allocator(), dir, &paths);
    }
    std.mem.sort([]const u8, paths.items, {}, struct {
        fn before(_: void, a: []const u8, b: []const u8) bool {
            return std.mem.lessThan(u8, a, b);
        }
    }.before);

    var total = Tally{};
    var circuits: usize = 0;
    var with_loops: usize = 0;
    var gave_up: std.ArrayList([]const u8) = .{};
    var unsettled: std.ArrayList([]const u8) = .{};
    for (paths.items, 0..) |path, index| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        const alloc = arena.allocator();
        // Many fixtures are diagnostics cases that must not compile.
        const topology = compile(alloc, path) catch continue;
        // The event engine asserts on a width it cannot hold; the compiler
        // of programs refuses the same topology with an error.
        _ = compiled_session.buildProgram(alloc, topology) catch continue;
        var pair = try Pair.init(alloc, topology);
        defer pair.deinit();
        if (pair.event.inputs.len == 0) continue;
        circuits += 1;
        for (pair.compiled.machine.program.blocks) |block| {
            if (block.loop) {
                with_loops += 1;
                break;
            }
        }
        var prng = std.Random.DefaultPrng.init(0xC1BC + index);
        pair.fuzz(prng.random(), 3000) catch |err| {
            std.debug.print("in {s}\n", .{path});
            return err;
        };
        total.add(pair.tally);
        if (pair.tally.event_gave_up) try gave_up.append(names_arena.allocator(), path);
        if (pair.tally.unsettled != 0) try unsettled.append(names_arena.allocator(), path);
    }
    // The corpus must not shrink to nothing unnoticed.
    try t.expect(circuits >= 200);
    try t.expect(with_loops >= 20);
    // The one oscillator: the event engine gives up on it first.
    try t.expectEqual(@as(usize, 1), gave_up.items.len);
    try t.expectEqualStrings("tests/fixtures/circuits/gated_oscillator.circ", gave_up.items[0]);
    try t.expectEqual(@as(usize, 0), unsettled.items.len);
    try t.expectEqual(@as(u64, 0), total.races);
    try t.expectEqual(@as(u64, 0), total.glitch_writes);
    try t.expectEqual(@as(u64, 0), total.stale_reads);
    try t.expect(total.steps > 700_000);
}
