//! The compiled engine inside a real artifact: `circ-compile` writes the
//! `.wasm`, Node instantiates it, and `tests/harness/compiled_engine.mjs`
//! drives it through the runtime's exports. Skips when `node` is missing.
const std = @import("std");
const build_options = @import("build_options");

const circ_compile_path = build_options.circ_compile_path;
const HARNESS = "tests/harness/compiled_engine.mjs";

fn nodeAvailable(allocator: std.mem.Allocator) !bool {
    const result = std.process.Child.run(.{ .allocator = allocator, .argv = &.{ "node", "--version" } }) catch |err| {
        if (err == error.FileNotFound) return false;
        return err;
    };
    return result.term == .Exited and result.term.Exited == 0;
}

/// Compile `source` and run the harness on it. Returns the harness's stdout.
fn drive(allocator: std.mem.Allocator, source: []const u8, harness_args: []const []const u8) !?[]const u8 {
    if (!try nodeAvailable(allocator)) {
        std.debug.print("SKIPPED (node not found on PATH)\n", .{});
        return null;
    }
    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_path = try tmp_dir.dir.realpathAlloc(allocator, ".");
    const out_wasm = try std.fs.path.join(allocator, &.{ tmp_path, "out.wasm" });

    const compile = try std.process.Child.run(.{ .allocator = allocator, .argv = &.{ circ_compile_path, source, "-o", out_wasm } });
    if (compile.term != .Exited or compile.term.Exited != 0) {
        std.debug.print("circ-compile failed:\n{s}\n{s}\n", .{ compile.stdout, compile.stderr });
        return error.CompileFailed;
    }

    var argv: std.ArrayList([]const u8) = .{};
    try argv.appendSlice(allocator, &.{ "node", HARNESS, harness_args[0], out_wasm });
    try argv.appendSlice(allocator, harness_args[1..]);
    const run = try std.process.Child.run(.{ .allocator = allocator, .argv = argv.items, .max_output_bytes = 1 << 20 });
    if (run.term != .Exited or run.term.Exited != 0) {
        std.debug.print("harness failed:\n{s}\n{s}\n", .{ run.stdout, run.stderr });
        return error.HarnessFailed;
    }
    return run.stdout;
}

test "an artifact runs the SAP-1 count program alike on both of its engines" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const out = (try drive(arena.allocator(), "tests/fixtures/compiled/sap1/computer.circ", &.{
        "check", "tests/fixtures/compiled/sap1/programs/count.sim", "400",
    })) orelse return;
    // 44 script steps and 800 clock edges, every node compared after each;
    // twenty cycles a count, so the display shows 19 or 20.
    try std.testing.expect(std.mem.startsWith(u8, out, "ok steps=844 out="));
}

test "an artifact reports an oscillator as a strict fault and as a lenient warning" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const out = (try drive(arena.allocator(), "tests/fixtures/circuits/gated_oscillator.circ", &.{ "fault", "enable" })) orelse return;
    try std.testing.expectEqualStrings("ok\n", out);
}
