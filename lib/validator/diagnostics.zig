const std = @import("std");
const codes = @import("codes");

pub const DiagnosticCode = codes.DiagnosticCode;
pub const Span = struct {
    file_id: u32,
    start_line: u32,
    start_col: u32,
    end_line: u32,
    end_col: u32,
};

pub const DiagnosticLevel = enum {
    err,
    warning,
};

pub const DiagnosticNote = struct {
    span: Span,
    message: []const u8,
};

pub const Diagnostic = struct {
    level: DiagnosticLevel,
    code: DiagnosticCode,
    span: Span,
    message: []const u8,
    notes: []const DiagnosticNote = &.{},
};

pub const DiagnosticList = std.ArrayList(Diagnostic);

pub fn initDiagnosticList() DiagnosticList {
    return .{};
}

pub fn levelForCode(code: DiagnosticCode) DiagnosticLevel {
    return switch (code) {
        .W001, .W002, .W003 => .warning,
        else => .err,
    };
}

pub fn makeDiagnostic(code: DiagnosticCode, span: Span) Diagnostic {
    return .{
        .level = levelForCode(code),
        .code = code,
        .span = span,
        .message = codes.defaultMessage(code),
        .notes = &.{},
    };
}

/// The path a diagnostic is reported under: the file its span names. The
/// root (file 0) keeps `root_path`, the path the user typed; an imported
/// file has the path the project loaded it by, the one a syntax error in
/// it is reported under. A single-file compile has no `file_paths`.
pub fn pathOf(root_path: []const u8, file_paths: []const []const u8, file_id: u32) []const u8 {
    if (file_id == 0 or file_id >= file_paths.len) return root_path;
    return file_paths[file_id];
}

pub fn formatDiagnosticLine(allocator: std.mem.Allocator, file_path: []const u8, diagnostic: Diagnostic) ![]u8 {
    const level_text = switch (diagnostic.level) {
        .err => "error",
        .warning => "warning",
    };
    return std.fmt.allocPrint(
        allocator,
        "{s}:{d}:{d}: {s}: {s}: {s}",
        .{
            file_path,
            diagnostic.span.start_line,
            diagnostic.span.start_col,
            level_text,
            @tagName(diagnostic.code),
            diagnostic.message,
        },
    );
}

// ---- messages that say how to fix the line -------------------------------
//
// A reader who pastes an error into a chat sees the message and nothing
// else: no reference, no page. These builders put what the correct line
// needs into the message itself.

pub const PortSide = enum { input, output };

/// True when `wrong` is plausibly a slip for `right`: the same name in
/// another case, one a prefix of the other (`input` for `in`, `o` for
/// `out`), one an abbreviation of the other (`clock` for `clk`), or one
/// edit apart.
pub fn nearName(wrong: []const u8, right: []const u8) bool {
    if (wrong.len == 0 or right.len == 0) return false;
    if (std.ascii.eqlIgnoreCase(wrong, right)) return true;
    if (std.ascii.startsWithIgnoreCase(wrong, right) or std.ascii.startsWithIgnoreCase(right, wrong)) return true;
    if (abbreviates(wrong, right) or abbreviates(right, wrong)) return true;
    if (wrong.len < 3 or right.len < 3) return false;
    return oneEditApart(wrong, right);
}

/// `short` keeps the first letter of `long` and drops some of the rest, in
/// order: `clk` from `clock`, `we` from `write`.
fn abbreviates(short: []const u8, long: []const u8) bool {
    if (short.len < 2 or short.len >= long.len) return false;
    if (std.ascii.toLower(short[0]) != std.ascii.toLower(long[0])) return false;
    var i: usize = 0;
    for (long) |c| {
        if (i < short.len and std.ascii.toLower(short[i]) == std.ascii.toLower(c)) i += 1;
    }
    return i == short.len;
}

fn oneEditApart(a: []const u8, b: []const u8) bool {
    const long = if (a.len >= b.len) a else b;
    const short = if (a.len >= b.len) b else a;
    if (long.len - short.len > 1) return false;
    var i: usize = 0;
    while (i < short.len and long[i] == short[i]) i += 1;
    if (i == short.len) return true;
    // One substitution (equal lengths) or one insertion in `long`.
    const rest_long = long[i + 1 ..];
    const rest_short = if (long.len == short.len) short[i + 1 ..] else short[i..];
    return std.mem.eql(u8, rest_long, rest_short);
}

/// The declared name a misspelt one most likely stands for, or null. Only
/// strong evidence counts, because a wrong guess that compiles is worse
/// than no guess: exactly one candidate that differs by case alone
/// (`carryin` for `CarryIn`), or, when none does, exactly one that is one
/// edit away, both names three letters or longer. Two candidates of the
/// same strength are a tie, and a tie is no suggestion.
pub fn suggestName(wrong: []const u8, candidates: []const []const u8) ?[]const u8 {
    var by_case: ?[]const u8 = null;
    var by_case_count: usize = 0;
    var by_edit: ?[]const u8 = null;
    var by_edit_count: usize = 0;
    for (candidates, 0..) |candidate, i| {
        if (std.mem.eql(u8, candidate, wrong)) continue;
        var seen = false;
        for (candidates[0..i]) |earlier| {
            if (std.mem.eql(u8, earlier, candidate)) seen = true;
        }
        if (seen) continue;
        if (std.ascii.eqlIgnoreCase(candidate, wrong)) {
            by_case = candidate;
            by_case_count += 1;
        } else if (wrong.len >= 3 and candidate.len >= 3 and oneEditApart(wrong, candidate)) {
            by_edit = candidate;
            by_edit_count += 1;
        }
    }
    if (by_case_count == 1) return by_case;
    if (by_case_count == 0 and by_edit_count == 1) return by_edit;
    return null;
}

fn writeNames(writer: anytype, names: []const []const u8) !void {
    for (names, 0..) |name, i| {
        if (i > 0) try writer.writeAll(", ");
        try writer.print("'{s}'", .{name});
    }
}

/// The digits a name ends in (`0` for `in0`), or null when it ends in none
/// or is nothing but digits.
fn numberSuffix(name: []const u8) ?[]const u8 {
    var start = name.len;
    while (start > 0 and std.ascii.isDigit(name[start - 1])) start -= 1;
    if (start == name.len or start == 0) return null;
    return name[start..];
}

/// For each unknown port, the port it most likely stands for, or null when
/// the guess would be arbitrary. `candidates` are the ports still free on
/// that side, in declaration order. Three rules, each on what the one
/// before left:
///
///   1. a near name (`select` for `sel`);
///   2. the same number at the end (`in0`, `in1` for `d0`, `d1`);
///   3. one unknown port and one candidate left: it can be no other.
///
/// Unknown ports that share a stem and differ only by number (`in1`,
/// `in2`) are a family, and rule 2 takes a family whole or not at all. A
/// caller who numbers from one against `d0`, `d1` would otherwise get
/// `in1` matched to `d1` and `in2` handed the leftover `d0` by rule 3:
/// the data inputs swapped, and a clean compile. A family that does not
/// match in full is left out of rule 3 as well.
///
/// Only with `symmetric` is what still remains paired off in order, the
/// `in0`, `in1` for `a`, `b` case, families included: where the inputs
/// are interchangeable no pairing can be wrong. Order says nothing about
/// meaning otherwise: on a mux with inputs `sel`, `d0`, `d1`, pairing
/// `x`, `y`, `z` in order would wire data to the select line. Caller owns
/// the slice.
pub fn suggestPorts(
    allocator: std.mem.Allocator,
    unknown: []const []const u8,
    candidates: []const []const u8,
    symmetric: bool,
) ![]?[]const u8 {
    const picks = try allocator.alloc(?[]const u8, unknown.len);
    errdefer allocator.free(picks);
    @memset(picks, null);
    const taken = try allocator.alloc(bool, candidates.len);
    defer allocator.free(taken);
    @memset(taken, false);

    for (unknown, 0..) |wrong, i| {
        var found: ?usize = null;
        var ambiguous = false;
        for (candidates, 0..) |candidate, c| {
            if (taken[c] or !nearName(wrong, candidate)) continue;
            if (found != null) ambiguous = true;
            found = c;
        }
        if (found != null and !ambiguous) {
            picks[i] = candidates[found.?];
            taken[found.?] = true;
        }
    }

    // Rule 2, a family at a time. `barred` marks the members of a family
    // that did not match in full: rule 3 may not finish what rule 2 would
    // not start.
    const barred = try allocator.alloc(bool, unknown.len);
    defer allocator.free(barred);
    @memset(barred, false);
    const by_number = try allocator.alloc(?usize, unknown.len);
    defer allocator.free(by_number);
    @memset(by_number, null);

    for (unknown, 0..) |wrong, i| {
        if (picks[i] != null) continue;
        const number = numberSuffix(wrong) orelse continue;
        var found: ?usize = null;
        var ambiguous = false;
        for (candidates, 0..) |candidate, c| {
            if (taken[c]) continue;
            const other = numberSuffix(candidate) orelse continue;
            if (!std.mem.eql(u8, number, other)) continue;
            if (found != null) ambiguous = true;
            found = c;
        }
        if (!ambiguous) by_number[i] = found;
    }
    for (unknown, 0..) |wrong, i| {
        if (picks[i] != null) continue;
        const number = numberSuffix(wrong) orelse continue;
        const stem = wrong[0 .. wrong.len - number.len];
        var whole = by_number[i] != null;
        for (unknown, 0..) |other, j| {
            if (j == i or picks[j] != null) continue;
            const other_number = numberSuffix(other) orelse continue;
            if (!std.mem.eql(u8, stem, other[0 .. other.len - other_number.len])) continue;
            if (by_number[j] == null) whole = false;
        }
        if (!whole) barred[i] = true;
    }
    for (by_number, 0..) |match, i| {
        const c = match orelse continue;
        if (barred[i]) continue;
        picks[i] = candidates[c];
        taken[c] = true;
    }

    var unknown_left: usize = 0;
    var barred_left = false;
    for (picks, 0..) |pick, i| {
        if (pick != null) continue;
        unknown_left += 1;
        if (barred[i]) barred_left = true;
    }
    var candidates_left: usize = 0;
    for (taken) |t| {
        if (!t) candidates_left += 1;
    }
    const last_one = unknown_left == 1 and !barred_left;
    if (unknown_left > 0 and unknown_left == candidates_left and (symmetric or last_one)) {
        var c: usize = 0;
        for (picks) |*pick| {
            if (pick.* != null) continue;
            while (taken[c]) c += 1;
            pick.* = candidates[c];
            taken[c] = true;
        }
    }
    return picks;
}

/// The one message for ports a component does not have, whatever the
/// component is (a primitive under E002, a sub-circuit under E012):
///
///   'and' has no input ports 'in0', 'in1'; its inputs are 'a', 'b'; did you mean a=, b=?
///   'and' has no output port 'q'; its output is 'out'; did you mean .out?
///
/// `ports` are all the ports on that side. `candidates` are the ones a
/// correction may name: the inputs still unconnected, or every output.
/// The correction is left off unless every unknown port has one, and it
/// lists them in the order the unknown ports were written. `symmetric`
/// is `suggestPorts`' licence to pair ports by order alone. `shortfall`
/// says the instance leaves more inputs open than it misnamed, the one
/// thing the caller's suppressed "unconnected input" errors would add.
pub fn unknownPortsMessage(
    allocator: std.mem.Allocator,
    side: PortSide,
    unknown: []const []const u8,
    type_name: []const u8,
    ports: []const []const u8,
    candidates: []const []const u8,
    symmetric: bool,
    shortfall: bool,
) ![]u8 {
    var out: std.ArrayList(u8) = .{};
    errdefer out.deinit(allocator);
    const writer = out.writer(allocator);
    const noun = @tagName(side);

    try writer.print("'{s}' has no {s} port{s} ", .{ type_name, noun, if (unknown.len == 1) "" else "s" });
    try writeNames(writer, unknown);
    if (ports.len == 0) {
        try writer.print("; it has no {s}s", .{noun});
    } else {
        try writer.print("; its {s}{s} ", .{ noun, if (ports.len == 1) " is" else "s are" });
        try writeNames(writer, ports);
    }
    if (shortfall) try writer.writeAll(", and each must be connected");

    const picks = try suggestPorts(allocator, unknown, candidates, symmetric);
    defer allocator.free(picks);
    var complete = picks.len > 0;
    for (picks) |pick| {
        if (pick == null) complete = false;
    }
    if (complete) {
        try writer.writeAll("; did you mean ");
        for (picks, 0..) |pick, i| {
            if (i > 0) try writer.writeAll(", ");
            switch (side) {
                .input => try writer.print("{s}=", .{pick.?}),
                .output => try writer.print(".{s}", .{pick.?}),
            }
        }
        try writer.writeAll("?");
    }
    return out.toOwnedSlice(allocator);
}
