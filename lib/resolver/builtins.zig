//! Embedded built-in `.circ` macro sources (Phase 8).
//! Sources live in `builtin_circ/` beside this file so `@embedFile` stays within the module path.
const std = @import("std");

pub const Name = enum {
    or_gate,
    nand,
    nor,
    xor,
    xnor,

    pub fn slice(self: Name) []const u8 {
        return switch (self) {
            .or_gate => "or",
            .nand => "nand",
            .nor => "nor",
            .xor => "xor",
            .xnor => "xnor",
        };
    }

    pub fn fileName(self: Name) []const u8 {
        return switch (self) {
            .or_gate => "or.circ",
            .nand => "nand.circ",
            .nor => "nor.circ",
            .xor => "xor.circ",
            .xnor => "xnor.circ",
        };
    }
};

pub const builtin_vpath_prefix = "<builtin>/";

pub const Entry = struct {
    name: Name,
    source: []const u8,
};

pub const table: []const Entry = &.{
    .{ .name = .or_gate, .source = @embedFile("builtin_circ/or.circ") },
    .{ .name = .nand, .source = @embedFile("builtin_circ/nand.circ") },
    .{ .name = .nor, .source = @embedFile("builtin_circ/nor.circ") },
    .{ .name = .xor, .source = @embedFile("builtin_circ/xor.circ") },
    .{ .name = .xnor, .source = @embedFile("builtin_circ/xnor.circ") },
};

/// True when `path` is one of the built-in macro files. Every one of them
/// is a two-input gate whose inputs `a` and `b` are interchangeable, which
/// is what lets a diagnostic pair misnamed ports with them in order; a
/// built-in with inputs that mean different things must not answer true
/// here. The test below holds the table to that.
pub fn isSymmetricGatePath(path: []const u8) bool {
    if (!std.mem.startsWith(u8, path, builtin_vpath_prefix)) return false;
    const file = path[builtin_vpath_prefix.len..];
    for (table) |entry| {
        if (std.mem.eql(u8, entry.name.fileName(), file)) return true;
    }
    return false;
}

test "every built-in macro is a gate over inputs a and b" {
    for (table) |entry| {
        try std.testing.expect(std.mem.indexOf(u8, entry.source, "] a, b\n") != null);
        const path = try std.fmt.allocPrint(std.testing.allocator, "{s}{s}", .{ builtin_vpath_prefix, entry.name.fileName() });
        defer std.testing.allocator.free(path);
        try std.testing.expect(isSymmetricGatePath(path));
    }
    try std.testing.expect(!isSymmetricGatePath("mux.circ"));
    try std.testing.expect(!isSymmetricGatePath("<builtin>/mux.circ"));
}

pub fn sourceForName(name: []const u8) ?[]const u8 {
    for (table) |entry| {
        if (std.mem.eql(u8, entry.name.slice(), name)) return entry.source;
    }
    return null;
}

pub fn isMacroImportAlias(alias: []const u8) bool {
    for (table) |e| {
        if (std.mem.eql(u8, e.name.slice(), alias)) return true;
    }
    return false;
}

/// Allocator-owned path like `"<builtin>/or.circ"`, or `null` if `alias` is not a macro.
pub fn virtualPathForMacroAlias(allocator: std.mem.Allocator, alias: []const u8) !?[]const u8 {
    for (table) |e| {
        if (std.mem.eql(u8, e.name.slice(), alias)) {
            return try std.fmt.allocPrint(allocator, "{s}{s}", .{ builtin_vpath_prefix, e.name.fileName() });
        }
    }
    return null;
}

pub fn sourceForPathSuffix(suffix: []const u8) ?[]const u8 {
    for (table) |entry| {
        if (std.mem.eql(u8, entry.name.fileName(), suffix)) return entry.source;
    }
    return null;
}
