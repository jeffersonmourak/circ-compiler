const std = @import("std");
const diagnostics = @import("diagnostics");
const ir = @import("ir_types");

fn toDiagnosticSpan(span: ir.Span) diagnostics.Span {
    return .{
        .file_id = span.file_id,
        .start_line = span.start_line,
        .start_col = span.start_col,
        .end_line = span.end_line,
        .end_col = span.end_col,
    };
}

pub fn run(
    allocator: std.mem.Allocator,
    module: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    for (module.components) |component| {
        switch (component.kind) {
            .unresolved_name => |name| {
                const message = try std.fmt.allocPrint(allocator, "undeclared name '{s}'", .{name});
                var diagnostic = diagnostics.makeDiagnostic(.E001, toDiagnosticSpan(component.span));
                diagnostic.message = message;
                try diagnostic_list.append(allocator, diagnostic);
            },
            else => {},
        }
    }

    try reportUndeclaredSignals(allocator, module, diagnostic_list);
}

fn findNamed(module: *const ir.Module, name: []const u8) ?ir.Component {
    for (module.components) |component| {
        const instance_name = component.instance_name orelse continue;
        if (std.mem.eql(u8, instance_name, name)) return component;
    }
    return null;
}

fn findComponent(module: *const ir.Module, id: ir.ComponentId) ?ir.Component {
    for (module.components) |component| {
        if (component.id.value == id.value) return component;
    }
    return null;
}

fn isKind(component: ir.Component, kind: ir.PrimitiveKind) bool {
    return component.kind == .primitive and component.kind.primitive == kind;
}

/// The resolver names an inline gate `__anon_<n>`; no source can write it.
fn isWritable(name: []const u8) bool {
    return !std.mem.startsWith(u8, name, "__anon_");
}

/// True when `name` is declared, as an output.
fn isOutputName(module: *const ir.Module, name: []const u8) bool {
    const declared = findNamed(module, name) orelse return false;
    return isKind(declared, .output_pin);
}

/// One use of a name is the same mistake as another when it is the same
/// name written the same way. An output's name is the exception: an
/// instance and a later output misread it for different reasons, and get
/// different sentences.
fn sameMistake(module: *const ir.Module, a: ir.UndeclaredSignal, b: ir.UndeclaredSignal) bool {
    if (a.dotted != b.dotted or !std.mem.eql(u8, a.name, b.name)) return false;
    return a.reader == b.reader or !isOutputName(module, a.name);
}

/// What an instance should read in place of output `name`: the signal
/// that drives it, as it would be written. Null when that is not one
/// name an instance can read: an inline gate, a slice, a concat, another
/// output, or a name that is itself undeclared.
fn driverOf(allocator: std.mem.Allocator, module: *const ir.Module, name: []const u8) !?[]u8 {
    for (module.outputs) |output| {
        if (!std.mem.eql(u8, output.name, name)) continue;
        const driver = findComponent(module, output.driver.component) orelse return null;
        const driver_name = driver.instance_name orelse return null;
        if (!isWritable(driver_name) or isKind(driver, .output_pin)) return null;
        if (isKind(driver, .input_pin)) return try allocator.dupe(u8, driver_name);
        return try std.fmt.allocPrint(allocator, "{s}.{s}", .{ driver_name, output.driver.port });
    }
    return null;
}

/// The names `ref` could have meant: every input and named instance, and
/// for an `output` the outputs declared above it.
fn readableNames(allocator: std.mem.Allocator, module: *const ir.Module, ref: ir.UndeclaredSignal) ![]const []const u8 {
    var names: std.ArrayList([]const u8) = .{};
    errdefer names.deinit(allocator);
    for (module.components) |component| {
        const name = component.instance_name orelse continue;
        if (!isWritable(name)) continue;
        if (isKind(component, .output_pin)) {
            if (ref.reader != .output or component.span.start_line >= ref.span.start_line) continue;
        }
        try names.append(allocator, name);
    }
    return names.toOwnedSlice(allocator);
}

fn messageFor(allocator: std.mem.Allocator, module: *const ir.Module, ref: ir.UndeclaredSignal) ![]u8 {
    // A name the file does declare, but as an output this reader cannot
    // see. "Undeclared" would be false; say what it is and what to read.
    if (findNamed(module, ref.name)) |declared| {
        if (isKind(declared, .output_pin)) {
            if (ref.reader == .output) {
                return std.fmt.allocPrint(
                    allocator,
                    "'{s}' is an output declared below, on line {d}; an output can read only the outputs declared above it",
                    .{ ref.name, declared.span.start_line },
                );
            }
            if (try driverOf(allocator, module, ref.name)) |driver| {
                defer allocator.free(driver);
                return std.fmt.allocPrint(
                    allocator,
                    "'{s}' is an output and cannot be read by an instance; read '{s}', which drives it",
                    .{ ref.name, driver },
                );
            }
            return std.fmt.allocPrint(allocator, "'{s}' is an output and cannot be read by an instance", .{ref.name});
        }
    }

    const candidates = try readableNames(allocator, module, ref);
    defer allocator.free(candidates);
    const what: []const u8 = if (ref.dotted) "instance" else "signal";
    if (diagnostics.suggestName(ref.name, candidates)) |meant| {
        return std.fmt.allocPrint(allocator, "undeclared {s} '{s}'; did you mean '{s}'?", .{ what, ref.name, meant });
    }
    return std.fmt.allocPrint(allocator, "undeclared {s} '{s}'", .{ what, ref.name });
}

/// E001 for every reference the resolver could not bind. A name used many
/// times is one mistake: the diagnostic sits on the first use and the
/// others ride along as notes.
fn reportUndeclaredSignals(
    allocator: std.mem.Allocator,
    module: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    for (module.undeclared, 0..) |ref, index| {
        var repeat = false;
        for (module.undeclared[0..index]) |earlier| {
            if (sameMistake(module, earlier, ref)) repeat = true;
        }
        if (repeat) continue;

        var notes: std.ArrayList(diagnostics.DiagnosticNote) = .{};
        errdefer notes.deinit(allocator);
        for (module.undeclared[index + 1 ..]) |later| {
            if (!sameMistake(module, later, ref)) continue;
            try notes.append(allocator, .{
                .span = toDiagnosticSpan(later.span),
                .message = try std.fmt.allocPrint(allocator, "'{s}' is also used here", .{ref.name}),
            });
        }

        var diagnostic = diagnostics.makeDiagnostic(.E001, toDiagnosticSpan(ref.span));
        diagnostic.message = try messageFor(allocator, module, ref);
        diagnostic.notes = try notes.toOwnedSlice(allocator);
        try diagnostic_list.append(allocator, diagnostic);
    }
}
