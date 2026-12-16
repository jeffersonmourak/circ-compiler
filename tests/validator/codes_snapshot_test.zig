//! Phase 9.3 — one formatted snapshot per diagnostic code (E001–E013, W001–W003).
const std = @import("std");
const translate = @import("translate");
const resolver = @import("resolver");
const diagnostics = @import("diagnostics");
const validator_run = @import("validator_run");
const validator_run_project = @import("validator_run_project");
const scan_imports = @import("scan_imports");
const import_cycle = @import("import_cycle");
const resolve_bodies = @import("resolve_bodies");
const golden = @import("golden");

fn relFixturePath(abs: []const u8) ?[]const u8 {
    const needle = "tests/fixtures/";
    if (std.mem.indexOf(u8, abs, needle)) |i| return abs[i..];
    return null;
}

fn normalizePathDisplay(abs: []const u8) []const u8 {
    return relFixturePath(abs) orelse abs;
}

fn normalizeMessage(allocator: std.mem.Allocator, msg: []const u8, paths: []const []const u8) ![]u8 {
    var rest = msg;
    var acc: std.ArrayList(u8) = .{};
    errdefer acc.deinit(allocator);

    while (rest.len > 0) {
        var best_pos: ?usize = null;
        var best_path: ?[]const u8 = null;

        for (paths) |p| {
            if (p.len == 0) continue;
            if (std.mem.indexOf(u8, rest, p)) |pos| {
                if (best_pos == null or pos < best_pos.? or
                    (pos == best_pos.? and p.len > best_path.?.len))
                {
                    best_pos = pos;
                    best_path = p;
                }
            }
        }

        const picked = best_path orelse {
            try acc.appendSlice(allocator, rest);
            return acc.toOwnedSlice(allocator);
        };
        const pos = best_pos.?;
        if (pos > 0) try acc.appendSlice(allocator, rest[0..pos]);
        try acc.appendSlice(allocator, normalizePathDisplay(picked));
        rest = rest[pos + picked.len ..];
    }

    return acc.toOwnedSlice(allocator);
}

fn normalizeDiagnostic(
    allocator: std.mem.Allocator,
    original: diagnostics.Diagnostic,
    paths: []const []const u8,
) !diagnostics.Diagnostic {
    const msg = try normalizeMessage(allocator, original.message, paths);
    errdefer allocator.free(msg);

    var note_list: std.ArrayList(diagnostics.DiagnosticNote) = .{};
    defer {
        for (note_list.items) |n| allocator.free(n.message);
        note_list.deinit(allocator);
    }

    for (original.notes) |note| {
        const nm = try normalizeMessage(allocator, note.message, paths);
        try note_list.append(allocator, .{
            .span = note.span,
            .message = nm,
        });
    }

    const notes_out = try note_list.toOwnedSlice(allocator);

    return .{
        .level = original.level,
        .code = original.code,
        .span = original.span,
        .message = msg,
        .notes = notes_out,
    };
}

fn hasHardErrors(items: []const diagnostics.Diagnostic) bool {
    for (items) |d| {
        if (d.level == .err) return true;
    }
    return false;
}

fn lessByLocation(_: void, lhs: diagnostics.Diagnostic, rhs: diagnostics.Diagnostic) bool {
    if (lhs.span.file_id != rhs.span.file_id) return lhs.span.file_id < rhs.span.file_id;
    if (lhs.span.start_line != rhs.span.start_line) return lhs.span.start_line < rhs.span.start_line;
    if (lhs.span.start_col != rhs.span.start_col) return lhs.span.start_col < rhs.span.start_col;
    return @intFromEnum(lhs.code) < @intFromEnum(rhs.code);
}

fn dumpDiagnostics(
    allocator: std.mem.Allocator,
    file_paths: []const []const u8,
    diagnostic_list: []const diagnostics.Diagnostic,
) ![]u8 {
    var owned: std.ArrayList(diagnostics.Diagnostic) = .{};
    defer {
        for (owned.items) |*d| {
            allocator.free(d.message);
            for (d.notes) |n| allocator.free(n.message);
            allocator.free(d.notes);
        }
        owned.deinit(allocator);
    }

    for (diagnostic_list) |d| {
        try owned.append(allocator, try normalizeDiagnostic(allocator, d, file_paths));
    }

    std.mem.sort(diagnostics.Diagnostic, owned.items, {}, lessByLocation);

    var out: std.ArrayList(u8) = .{};
    errdefer out.deinit(allocator);
    const writer = out.writer(allocator);

    if (owned.items.len == 0) {
        try writer.writeAll("<clean>\n");
        return out.toOwnedSlice(allocator);
    }

    for (owned.items) |diagnostic| {
        const display_path = normalizePathDisplay(file_paths[diagnostic.span.file_id]);
        const line = try diagnostics.formatDiagnosticLine(allocator, display_path, diagnostic);
        defer allocator.free(line);
        try writer.writeAll(line);
        try writer.writeByte('\n');

        for (diagnostic.notes) |note| {
            const note_path = normalizePathDisplay(file_paths[note.span.file_id]);
            const note_line = try std.fmt.allocPrint(
                allocator,
                "  note: {s}:{d}:{d}: {s}",
                .{ note_path, note.span.start_line, note.span.start_col, note.message },
            );
            defer allocator.free(note_line);
            try writer.writeAll(note_line);
            try writer.writeByte('\n');
        }
    }

    return out.toOwnedSlice(allocator);
}

fn runSingleFile(allocator: std.mem.Allocator, source_path: []const u8) ![]const u8 {
    const source = try std.fs.cwd().readFileAlloc(allocator, source_path, 1024 * 1024);
    const ast_file = try translate.parseSource(allocator, 0, source);
    const ir_module = try resolver.resolve(allocator, ast_file, 0);
    var diagnostic_list = try validator_run.run(allocator, &ir_module);
    defer diagnostic_list.deinit(allocator);

    const paths = try allocator.alloc([]const u8, 1);
    defer allocator.free(paths);
    paths[0] = source_path;

    return try dumpDiagnostics(allocator, paths, diagnostic_list.items);
}

fn runProject(allocator: std.mem.Allocator, root_path: []const u8) ![]const u8 {
    var scan = try scan_imports.scanProjectImports(allocator, root_path);
    defer scan.deinit(allocator);

    var merged: std.ArrayList(diagnostics.Diagnostic) = .{};
    defer merged.deinit(allocator);
    try merged.appendSlice(allocator, scan.diagnostics.items);

    var paths_for_dump: []const []const u8 = scan.file_paths;

    if (!hasHardErrors(scan.diagnostics.items)) {
        var cycle = try import_cycle.analyzeImports(allocator, scan.file_paths, scan.import_table);
        defer cycle.deinit(allocator);
        try merged.appendSlice(allocator, cycle.diagnostics.items);

        if (!hasHardErrors(cycle.diagnostics.items)) {
            var resolver_diagnostics = diagnostics.initDiagnosticList();
            defer resolver_diagnostics.deinit(allocator);
            const project = try resolve_bodies.resolveBodies(
                allocator,
                scan.file_paths,
                scan.import_table,
                cycle.topo_order,
                &resolver_diagnostics,
            );
            try merged.appendSlice(allocator, resolver_diagnostics.items);
            var val_list = try validator_run_project.run(allocator, &project);
            defer val_list.deinit(allocator);
            try merged.appendSlice(allocator, val_list.items);
            paths_for_dump = project.file_paths;
        }
    }

    return try dumpDiagnostics(allocator, paths_for_dump, merged.items);
}

const Single = struct { path: []const u8, golden: []const u8 };

const single_fixtures = [_]Single{
    .{ .path = "tests/fixtures/circuits/E001_undeclared.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared.txt" },
    .{ .path = "tests/fixtures/circuits/E002_unknown_port.circ", .golden = "tests/fixtures/expected-diagnostics/E002_unknown_port.txt" },
    .{ .path = "tests/fixtures/circuits/E001_undeclared_signal.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared_signal.txt" },
    .{ .path = "tests/fixtures/circuits/E001_unreadable_output.circ", .golden = "tests/fixtures/expected-diagnostics/E001_unreadable_output.txt" },
    .{ .path = "tests/fixtures/circuits/E002_unknown_input_ports.circ", .golden = "tests/fixtures/expected-diagnostics/E002_unknown_input_ports.txt" },
    .{ .path = "tests/fixtures/circuits/E003_multi_driver.circ", .golden = "tests/fixtures/expected-diagnostics/E003_multi_driver.txt" },
    .{ .path = "tests/fixtures/circuits/E004_unconnected_required_input.circ", .golden = "tests/fixtures/expected-diagnostics/E004_unconnected_required_input.txt" },
    .{ .path = "tests/fixtures/circuits/E005_duplicate_name.circ", .golden = "tests/fixtures/expected-diagnostics/E005_duplicate_name.txt" },
    .{ .path = "tests/fixtures/circuits/E006_shadows_builtin.circ", .golden = "tests/fixtures/expected-diagnostics/E006_shadows_builtin.txt" },
    .{ .path = "tests/fixtures/circuits/E007_unassigned_output.circ", .golden = "tests/fixtures/expected-diagnostics/E007_unassigned_output.txt" },
    .{ .path = "tests/fixtures/circuits/E008_simple_loop.circ", .golden = "tests/fixtures/expected-diagnostics/E008_simple_loop.txt" },
    .{ .path = "tests/fixtures/circuits/E014_width_mismatch.circ", .golden = "tests/fixtures/expected-diagnostics/E014_width_mismatch.txt" },
    .{ .path = "tests/fixtures/circuits/E017_memory_no_widths.circ", .golden = "tests/fixtures/expected-diagnostics/E017_memory_no_widths.txt" },
    .{ .path = "tests/fixtures/circuits/E017_memory_one_width.circ", .golden = "tests/fixtures/expected-diagnostics/E017_memory_one_width.txt" },
    .{ .path = "tests/fixtures/circuits/E017_memory_type_width.circ", .golden = "tests/fixtures/expected-diagnostics/E017_memory_type_width.txt" },
    .{ .path = "tests/fixtures/circuits/E017_memory_ident_list.circ", .golden = "tests/fixtures/expected-diagnostics/E017_memory_ident_list.txt" },
    .{ .path = "tests/fixtures/circuits/E018_memory_width_range.circ", .golden = "tests/fixtures/expected-diagnostics/E018_memory_width_range.txt" },
    .{ .path = "tests/fixtures/circuits/E002_memory_unknown_port.circ", .golden = "tests/fixtures/expected-diagnostics/E002_memory_unknown_port.txt" },
    .{ .path = "tests/fixtures/circuits/E004_memory_missing_ports.circ", .golden = "tests/fixtures/expected-diagnostics/E004_memory_missing_ports.txt" },
    .{ .path = "tests/fixtures/circuits/E014_memory_port_width.circ", .golden = "tests/fixtures/expected-diagnostics/E014_memory_port_width.txt" },
    .{ .path = "tests/fixtures/circuits/E006_shadows_memory.circ", .golden = "tests/fixtures/expected-diagnostics/E006_shadows_memory.txt" },
    .{ .path = "tests/fixtures/circuits/E008_rom_loop.circ", .golden = "tests/fixtures/expected-diagnostics/E008_rom_loop.txt" },
    .{ .path = "tests/fixtures/circuits/clean_ram_feedback.circ", .golden = "tests/fixtures/expected-diagnostics/clean_ram_feedback.txt" },
    .{ .path = "tests/fixtures/circuits/W001_unused_input.circ", .golden = "tests/fixtures/expected-diagnostics/W001_unused_input.txt" },
    .{ .path = "tests/fixtures/circuits/W002_dangling_output.circ", .golden = "tests/fixtures/expected-diagnostics/W002_dangling_output.txt" },
    .{ .path = "tests/fixtures/circuits/W003_unused_import.circ", .golden = "tests/fixtures/expected-diagnostics/W003_unused_import.txt" },
};

const Project = struct { root: []const u8, golden: []const u8 };

const project_fixtures = [_]Project{
    .{ .root = "tests/fixtures/projects/missing_import/root.circ", .golden = "tests/fixtures/expected-diagnostics/E009_missing_import.txt" },
    .{ .root = "tests/fixtures/projects/E010_import_cycle/root.circ", .golden = "tests/fixtures/expected-diagnostics/E010_import_cycle.txt" },
    .{ .root = "tests/fixtures/projects/macro_import_collision/root.circ", .golden = "tests/fixtures/expected-diagnostics/E011_macro_import_collision.txt" },
    .{ .root = "tests/fixtures/projects/E012_unknown_port/root.circ", .golden = "tests/fixtures/expected-diagnostics/E012_unknown_port.txt" },
    .{ .root = "tests/fixtures/projects/E012_unknown_input_ports/root.circ", .golden = "tests/fixtures/expected-diagnostics/E012_unknown_input_ports.txt" },
    .{ .root = "tests/fixtures/projects/E001_undeclared_signal/root.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared_signal_project.txt" },
    .{ .root = "tests/fixtures/projects/E012_unknown_ports_no_guess/root.circ", .golden = "tests/fixtures/expected-diagnostics/E012_unknown_ports_no_guess.txt" },
    .{ .root = "tests/fixtures/projects/port_names_alu/root.circ", .golden = "tests/fixtures/expected-diagnostics/port_names_alu.txt" },
    .{ .root = "tests/fixtures/projects/E013_missing_input/root.circ", .golden = "tests/fixtures/expected-diagnostics/E013_missing_input.txt" },
    .{ .root = "tests/fixtures/projects/E015_scalar_subcircuit_widened/root.circ", .golden = "tests/fixtures/expected-diagnostics/E015_scalar_subcircuit_widened.txt" },
    .{ .root = "tests/fixtures/projects/E016_arity_over/root.circ", .golden = "tests/fixtures/expected-diagnostics/E016_arity_over.txt" },
    .{ .root = "tests/fixtures/projects/E016_arity_under/root.circ", .golden = "tests/fixtures/expected-diagnostics/E016_arity_under.txt" },
    .{ .root = "tests/fixtures/projects/W002_dangling_subcircuit_output/root.circ", .golden = "tests/fixtures/expected-diagnostics/W002_dangling_subcircuit_output.txt" },
    .{ .root = "tests/fixtures/projects/memory_parametric/root.circ", .golden = "tests/fixtures/expected-diagnostics/memory_parametric_clean.txt" },
    .{ .root = "tests/fixtures/projects/E011_memory_alias/root.circ", .golden = "tests/fixtures/expected-diagnostics/E011_memory_alias.txt" },
    .{ .root = "tests/fixtures/circuits/E002_macro_slice_out_of_range.circ", .golden = "tests/fixtures/expected-diagnostics/E002_macro_slice_out_of_range.txt" },
    .{ .root = "tests/fixtures/circuits/E001_undeclared_output_driver.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared_output_driver.txt" },
    .{ .root = "tests/fixtures/circuits/E001_undeclared_gate_input.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared_gate_input.txt" },
    .{ .root = "tests/fixtures/circuits/E001_undeclared_macro_input.circ", .golden = "tests/fixtures/expected-diagnostics/E001_undeclared_macro_input.txt" },
    .{ .root = "tests/fixtures/circuits/E001_output_read_by_instance.circ", .golden = "tests/fixtures/expected-diagnostics/E001_output_read_by_instance.txt" },
    .{ .root = "tests/fixtures/circuits/E001_output_inline_gate.circ", .golden = "tests/fixtures/expected-diagnostics/E001_output_inline_gate.txt" },
};

test "Phase 9.3 diagnostic code snapshots (single-file full validator)" {
    for (single_fixtures) |fx| {
        var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
        defer arena.deinit();
        const allocator = arena.allocator();

        const dump = try runSingleFile(allocator, fx.path);
        golden.expectGolden(dump, fx.golden) catch |err| {
            std.debug.print("Code snapshot failed: {s}\n", .{fx.path});
            return err;
        };
    }
}

test "Phase 9.3 diagnostic code snapshots (project pipeline)" {
    for (project_fixtures) |fx| {
        var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
        defer arena.deinit();
        const allocator = arena.allocator();

        const dump = try runProject(allocator, fx.root);
        golden.expectGolden(dump, fx.golden) catch |err| {
            std.debug.print("Project code snapshot failed: {s}\n", .{fx.root});
            return err;
        };
    }
}

fn countCode(items: []const diagnostics.Diagnostic, code: diagnostics.DiagnosticCode) usize {
    var n: usize = 0;
    for (items) |d| {
        if (d.code == code) n += 1;
    }
    return n;
}

fn projectDiagnostics(allocator: std.mem.Allocator, root_path: []const u8) ![]const diagnostics.Diagnostic {
    const scan = try scan_imports.scanProjectImports(allocator, root_path);
    const cycle = try import_cycle.analyzeImports(allocator, scan.file_paths, scan.import_table);
    var resolver_diagnostics = diagnostics.initDiagnosticList();
    const project = try resolve_bodies.resolveBodies(allocator, scan.file_paths, scan.import_table, cycle.topo_order, &resolver_diagnostics);
    const validated = try validator_run_project.run(allocator, &project);
    var all = diagnostics.initDiagnosticList();
    try all.appendSlice(allocator, scan.diagnostics.items);
    try all.appendSlice(allocator, cycle.diagnostics.items);
    try all.appendSlice(allocator, resolver_diagnostics.items);
    try all.appendSlice(allocator, validated.items);
    return all.items;
}

test "a wrong port convention is one error per instance, not four" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    // 13 `and` gates and 8 `or`/`xor` macros, each written with in0=/in1=.
    // Each was four errors: two unknown ports, two unconnected inputs.
    const items = try projectDiagnostics(a, "tests/fixtures/projects/port_names_alu/root.circ");
    try std.testing.expectEqual(@as(usize, 21), items.len);
    try std.testing.expectEqual(@as(usize, 13), countCode(items, .E002));
    try std.testing.expectEqual(@as(usize, 8), countCode(items, .E012));
    try std.testing.expectEqual(@as(usize, 0), countCode(items, .E004));
    try std.testing.expectEqual(@as(usize, 0), countCode(items, .E013));

    // A primitive and a sub-circuit get the same sentence under their own code.
    for (items) |d| {
        const name: []const u8 = if (d.code == .E002) "and" else if (std.mem.indexOf(u8, d.message, "'xor'") != null) "xor" else "or";
        const expected = try std.fmt.allocPrint(a, "'{s}' has no input ports 'in0', 'in1'; its inputs are 'a', 'b'; did you mean a=, b=?", .{name});
        try std.testing.expectEqualStrings(expected, d.message);
    }
}

test "an unconnected input with no unknown port still reports on its own" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const ast_file = try translate.parseSource(a, 0, "input a\ninput b\nand g(a=a)\noutput o(in=g.out)\n");
    const ir_module = try resolver.resolve(a, ast_file, 0);
    const single = try validator_run.run(a, &ir_module);
    try std.testing.expectEqual(@as(usize, 1), countCode(single.items, .E004));
    try std.testing.expectEqual(@as(usize, 0), countCode(single.items, .E002));
    for (single.items) |d| {
        if (d.code == .E004) try std.testing.expectEqualStrings("required input 'b' is unconnected", d.message);
    }

    const project = try projectDiagnostics(a, "tests/fixtures/projects/E013_missing_input/root.circ");
    try std.testing.expect(countCode(project, .E013) > 0);
    try std.testing.expectEqual(@as(usize, 0), countCode(project, .E012));
}

fn singleDiagnostics(allocator: std.mem.Allocator, source: []const u8) ![]const diagnostics.Diagnostic {
    const ast_file = try translate.parseSource(allocator, 0, source);
    const ir_module = try resolver.resolve(allocator, ast_file, 0);
    const list = try validator_run.run(allocator, &ir_module);
    return list.items;
}

fn onlyError(items: []const diagnostics.Diagnostic) !diagnostics.Diagnostic {
    var found: ?diagnostics.Diagnostic = null;
    for (items) |d| {
        if (d.level != .err) continue;
        try std.testing.expect(found == null);
        found = d;
    }
    return found orelse error.TestExpectedError;
}

test "an undeclared signal is one E001 at the use, with no unconnected-input error" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    // On a primitive. W001 for the unused input stays: it is true, and
    // often the other half of the clue.
    const primitive = try singleDiagnostics(a, "input a\nnot n(in=c)\noutput o(in=n.out)\n");
    const on_primitive = try onlyError(primitive);
    try std.testing.expectEqual(diagnostics.DiagnosticCode.E001, on_primitive.code);
    try std.testing.expectEqualStrings("undeclared signal 'c'", on_primitive.message);
    try std.testing.expectEqual(@as(u32, 2), on_primitive.span.start_line);
    try std.testing.expectEqual(@as(u32, 10), on_primitive.span.start_col);
    try std.testing.expectEqual(@as(usize, 1), countCode(primitive, .W001));

    // In an `output`: neither "unconnected" nor "no assigned driver".
    const output = try onlyError(try singleDiagnostics(a, "input a\noutput o(in=c)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'c'", output.message);

    // `x.out` names an instance, and is not an unknown output port.
    const instance = try onlyError(try singleDiagnostics(a, "input a\nnot n(in=x.out)\noutput o(in=n.out)\n"));
    try std.testing.expectEqual(diagnostics.DiagnosticCode.E001, instance.code);
    try std.testing.expectEqualStrings("undeclared instance 'x'", instance.message);

    // On a sub-circuit input: no E013 beside it. An input left open with
    // no bad name is still E013.
    const project = try projectDiagnostics(a, "tests/fixtures/projects/E001_undeclared_signal/root.circ");
    try std.testing.expectEqual(@as(usize, 3), countCode(project, .E001));
    try std.testing.expectEqual(@as(usize, 1), countCode(project, .E013));
    for (project) |d| {
        if (d.code == .E013) try std.testing.expectEqualStrings("sub-circuit 'ha' is missing required input 'b'", d.message);
    }

    // A slice or a concat of an undeclared name used to compile.
    const slice = try onlyError(try singleDiagnostics(a, "input a\nnot n(in=q[0])\noutput o(in=n.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'q'", slice.message);
    const concat = try onlyError(try singleDiagnostics(a, "input a\noutput[2] o(in={a, zz})\n"));
    try std.testing.expectEqualStrings("undeclared signal 'zz'", concat.message);

    // A forward reference to an instance is legal and stays clean.
    const forward = try singleDiagnostics(a, "input a\nnot n(in=m.out)\nnot m(in=a)\noutput o(in=n.out)\n");
    try std.testing.expectEqual(@as(usize, 0), forward.len);

    // A genuinely open input is still E004, and nothing else.
    const open = try onlyError(try singleDiagnostics(a, "input a\ninput b\nand g(a=a)\noutput o(in=g.out)\n"));
    try std.testing.expectEqual(diagnostics.DiagnosticCode.E004, open.code);
    try std.testing.expectEqualStrings("required input 'b' is unconnected", open.message);
}

test "an undeclared signal is suggested a name only on strong evidence" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const by_case = try onlyError(try singleDiagnostics(a, "input CarryIn, b\nand g(a=carryin, b=b)\noutput o(in=g.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'carryin'; did you mean 'CarryIn'?", by_case.message);

    const by_edit = try onlyError(try singleDiagnostics(a, "input total, b\nand g(a=totl, b=b)\noutput o(in=g.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'totl'; did you mean 'total'?", by_edit.message);

    // `sum` is one edit from `sum1` and from `sum2`: a tie is no evidence.
    const tie = try onlyError(try singleDiagnostics(a, "input sum1, sum2\nand g(a=sum, b=sum1)\noutput o(in=g.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'sum'", tie.message);

    // Two names differing from it by case alone: also a tie.
    const case_tie = try onlyError(try singleDiagnostics(a, "input Sel, SEL\nand g(a=sel, b=Sel)\noutput o(in=g.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'sel'", case_tie.message);

    // One-letter names are all one edit apart: never a suggestion.
    const short = try onlyError(try singleDiagnostics(a, "input a\nnot n(in=c)\noutput o(in=n.out)\n"));
    try std.testing.expectEqualStrings("undeclared signal 'c'", short.message);
}

test "a repeated undeclared name is one error with the other uses as notes" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const items = try singleDiagnostics(
        a,
        "input total, b\nand g(a=totl, b=b)\nand h(a=totl, b=g.out)\noutput o(in=h.out)\noutput p(in=totl)\n",
    );
    const d = try onlyError(items);
    try std.testing.expectEqualStrings("undeclared signal 'totl'; did you mean 'total'?", d.message);
    try std.testing.expectEqual(@as(u32, 2), d.span.start_line);
    try std.testing.expectEqual(@as(usize, 2), d.notes.len);
    try std.testing.expectEqual(@as(u32, 3), d.notes[0].span.start_line);
    try std.testing.expectEqual(@as(u32, 5), d.notes[1].span.start_line);
    try std.testing.expectEqualStrings("'totl' is also used here", d.notes[0].message);
}

test "an output's name read where it cannot be is not called undeclared" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const by_instance = try onlyError(try singleDiagnostics(
        a,
        "input a\nnot n(in=a)\nnot m(in=o)\noutput o(in=n.out)\noutput p(in=m.out)\n",
    ));
    try std.testing.expectEqual(diagnostics.DiagnosticCode.E001, by_instance.code);
    try std.testing.expectEqualStrings(
        "'o' is an output and cannot be read by an instance; read 'n.out', which drives it",
        by_instance.message,
    );

    // No one name drives it: the plain sentence.
    const no_driver = try onlyError(try singleDiagnostics(
        a,
        "input a, b\nnot m(in=o)\noutput[2] o(in={a, b})\noutput p(in=m.out)\n",
    ));
    try std.testing.expectEqualStrings("'o' is an output and cannot be read by an instance", no_driver.message);

    const below = try onlyError(try singleDiagnostics(
        a,
        "input a\nnot n(in=a)\noutput early(in=late.out)\noutput late(in=n.out)\n",
    ));
    try std.testing.expectEqualStrings(
        "'late' is an output declared below, on line 4; an output can read only the outputs declared above it",
        below.message,
    );

    // An output reading one declared above it is legal and stays clean.
    const above = try singleDiagnostics(a, "input a\nnot n(in=a)\noutput late(in=n.out)\noutput early(in=late.out)\n");
    try std.testing.expectEqual(@as(usize, 0), above.len);
}

test "an unknown port and an undeclared signal on one instance report together" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    // The undeclared name is on the unknown port itself, so no connection
    // carries that port. Both mistakes still surface in one round, and
    // neither input is called unconnected.
    const on_port = try singleDiagnostics(a, "input a\nand g(zz=c, b=a)\noutput o(in=g.out)\n");
    try std.testing.expectEqual(@as(usize, 2), on_port.len);
    try std.testing.expectEqual(@as(usize, 0), countCode(on_port, .E004));
    for (on_port) |d| switch (d.code) {
        .E001 => try std.testing.expectEqualStrings("undeclared signal 'c'", d.message),
        .E002 => {
            try std.testing.expectEqualStrings("'and' has no input port 'zz'; its inputs are 'a', 'b'; did you mean a=?", d.message);
            try std.testing.expectEqual(@as(u32, 7), d.span.start_col);
        },
        else => return error.TestUnexpectedResult,
    };

    // The same instance written the other way round: the unknown port has
    // a connection, the undeclared name is on another unknown port.
    const mixed = try singleDiagnostics(a, "input A\nand g(in0=A, in1=bb)\noutput o(in=g.out)\n");
    try std.testing.expectEqual(@as(usize, 2), mixed.len);
    for (mixed) |d| switch (d.code) {
        .E001 => try std.testing.expectEqualStrings("undeclared signal 'bb'", d.message),
        .E002 => try std.testing.expectEqualStrings(
            "'and' has no input ports 'in0', 'in1'; its inputs are 'a', 'b'; did you mean a=, b=?",
            d.message,
        ),
        else => return error.TestUnexpectedResult,
    };

    // A sub-circuit, under E012.
    const project = try projectDiagnostics(a, "tests/fixtures/projects/E001_undeclared_signal/root.circ");
    var e012: usize = 0;
    for (project) |d| {
        if (d.code != .E012) continue;
        e012 += 1;
        try std.testing.expectEqualStrings("'xor' has no input port 'zz'; its inputs are 'a', 'b'; did you mean b=?", d.message);
    }
    try std.testing.expectEqual(@as(usize, 1), e012);
}
