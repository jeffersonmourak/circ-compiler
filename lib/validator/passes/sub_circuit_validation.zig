const std = @import("std");
const diagnostics = @import("diagnostics");
const ir = @import("ir_types");
const memory_validation = @import("memory_validation");
const builtins = @import("builtins");

fn toDiagnosticSpan(span: ir.Span) diagnostics.Span {
    return .{
        .file_id = span.file_id,
        .start_line = span.start_line,
        .start_col = span.start_col,
        .end_line = span.end_line,
        .end_col = span.end_col,
    };
}

fn findTargetModule(project: *const ir.Project, importing_file: ir.FileId, alias: []const u8) ?*const ir.Module {
    for (project.import_table) |entry| {
        if (entry.importing_file.value == importing_file.value and
            std.mem.eql(u8, entry.alias, alias))
        {
            return &project.files[entry.target_file.value];
        }
    }
    return null;
}

fn targetForRef(project: *const ir.Project, importing_file: ir.FileId, ref: ir.UnresolvedRef) ?*const ir.Module {
    if (ref.specialized_target_file) |spec| return &project.files[spec.value];
    return findTargetModule(project, importing_file, ref.name);
}

fn hasInputPort(target: *const ir.Module, port: []const u8) bool {
    for (target.inputs) |input| {
        if (std.mem.eql(u8, input.name, port)) return true;
    }
    return false;
}

fn hasOutputPort(target: *const ir.Module, port: []const u8) bool {
    for (target.outputs) |output| {
        if (std.mem.eql(u8, output.name, port)) return true;
    }
    return false;
}

fn inputPortWidth(target: *const ir.Module, port: []const u8) ?u8 {
    for (target.inputs) |input| {
        if (std.mem.eql(u8, input.name, port)) return input.width;
    }
    return null;
}

fn outputPortWidth(target: *const ir.Module, port: []const u8) ?u8 {
    for (target.outputs) |output| {
        if (std.mem.eql(u8, output.name, port)) return output.width;
    }
    return null;
}

fn endpointWidth(
    project: *const ir.Project,
    module: *const ir.Module,
    component: ir.Component,
    port: []const u8,
    side: enum { from, to },
) ?u8 {
    return switch (component.kind) {
        .primitive => component.width,
        .sub_circuit_ref => |ref| blk: {
            const target = targetForRef(project, module.file_id, ref) orelse break :blk null;
            break :blk switch (side) {
                .from => outputPortWidth(target, port),
                .to => inputPortWidth(target, port),
            };
        },
        // Slice and concat have a single, well-defined output width on
        // their `out` port (set by the resolver to `hi - lo` and the sum
        // of operand widths respectively). Their input ports vary by
        // operand and don't carry a single port-width contract, so the
        // `.to` side stays null and any mismatch surfaces at the
        // upstream gate's port instead.
        .slice, .concat => switch (side) {
            .from => component.width,
            .to => null,
        },
        .memory => |m| memory_validation.memoryPortWidth(m, port, switch (side) {
            .from => .from,
            .to => .to,
        }),
        .unresolved_name => null,
    };
}

fn findComponent(module: *const ir.Module, id: ir.ComponentId) ?ir.Component {
    for (module.components) |c| {
        if (c.id.value == id.value) return c;
    }
    return null;
}

fn hasDriver(module: *const ir.Module, component_id: ir.ComponentId, port: []const u8) bool {
    for (module.connections) |conn| {
        if (conn.to.component.value == component_id.value and std.mem.eql(u8, conn.to.port, port)) return true;
    }
    return false;
}

/// A callee with no pins at all did not resolve: a parametric file whose
/// call site failed to specialize (E015, E016), or a file that did not
/// parse. Its own diagnostic says why; "it has no inputs" would be a false
/// statement about the file the user wrote.
fn isUnresolved(target: *const ir.Module) bool {
    return target.inputs.len == 0 and target.outputs.len == 0;
}

fn portNames(allocator: std.mem.Allocator, pins: anytype) ![]const []const u8 {
    const names = try allocator.alloc([]const u8, pins.len);
    for (pins, 0..) |pin, i| names[i] = pin.name;
    return names;
}

/// The distinct ports of `component` connected under a name `target` does
/// not declare as an input, in source order. Caller owns the slice.
fn unknownInputs(
    allocator: std.mem.Allocator,
    module: *const ir.Module,
    component: ir.Component,
    target: *const ir.Module,
) ![]const []const u8 {
    var unknown: std.ArrayList([]const u8) = .{};
    errdefer unknown.deinit(allocator);
    for (module.connections) |conn| {
        if (conn.to.component.value != component.id.value) continue;
        if (hasInputPort(target, conn.to.port)) continue;
        var repeated = false;
        for (unknown.items) |name| {
            if (std.mem.eql(u8, name, conn.to.port)) repeated = true;
        }
        if (!repeated) try unknown.append(allocator, conn.to.port);
    }
    // A port bound to an undeclared name makes no connection, but the
    // source still names it.
    for (module.undeclared) |ref| {
        if (ref.sink.component.value != component.id.value) continue;
        if (hasInputPort(target, ref.sink.port)) continue;
        var repeated = false;
        for (unknown.items) |name| {
            if (std.mem.eql(u8, name, ref.sink.port)) repeated = true;
        }
        if (!repeated) try unknown.append(allocator, ref.sink.port);
    }
    return unknown.toOwnedSlice(allocator);
}

fn spanBefore(a: ir.Span, b: ir.Span) bool {
    if (a.start_line != b.start_line) return a.start_line < b.start_line;
    return a.start_col < b.start_col;
}

/// One E012 for every input port `component` names that `target` lacks,
/// on the first such binding in source, whether its value made a
/// connection or named nothing.
fn reportUnknownInputs(
    allocator: std.mem.Allocator,
    project: *const ir.Project,
    module: *const ir.Module,
    component: ir.Component,
    target: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    var first: ?ir.Span = null;
    for (module.connections) |conn| {
        if (conn.to.component.value != component.id.value) continue;
        if (hasInputPort(target, conn.to.port)) continue;
        if (first == null or spanBefore(conn.span, first.?)) first = conn.span;
    }
    for (module.undeclared) |undeclared| {
        if (undeclared.sink.component.value != component.id.value) continue;
        if (hasInputPort(target, undeclared.sink.port)) continue;
        if (first == null or spanBefore(undeclared.sink_span, first.?)) first = undeclared.sink_span;
    }
    const at = first orelse return;

    const unknown = try unknownInputs(allocator, module, component, target);
    defer allocator.free(unknown);
    const inputs = try portNames(allocator, target.inputs);
    defer allocator.free(inputs);
    var free: std.ArrayList([]const u8) = .{};
    defer free.deinit(allocator);
    for (inputs) |port| {
        if (!hasDriver(module, component.id, port)) try free.append(allocator, port);
    }
    var d = diagnostics.makeDiagnostic(.E012, toDiagnosticSpan(at));
    d.message = try diagnostics.unknownPortsMessage(
        allocator,
        .input,
        unknown,
        component.kind.sub_circuit_ref.name,
        inputs,
        free.items,
        // A callee's inputs mean different things, so unknown ports are
        // never paired with them by order. The built-in gates are the
        // exception: `or`'s `a` and `b` are `and`'s.
        builtins.isSymmetricGatePath(project.file_paths[target.effectiveSourceFileId().value]),
        free.items.len > unknown.len,
    );
    try diagnostic_list.append(allocator, d);
}

pub fn runForModule(
    allocator: std.mem.Allocator,
    project: *const ir.Project,
    module: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    // E012: unknown sub-circuit port on connections. The message is the one
    // `port_validation` gives a primitive under E002, and like it the
    // unknown inputs of one instance are one error, at the first of them.
    var reported: std.ArrayList(ir.ComponentId) = .{};
    defer reported.deinit(allocator);

    for (module.connections) |conn| {
        // Check destination port (input side of target)
        if (findComponent(module, conn.to.component)) |to_comp| {
            if (to_comp.kind == .sub_circuit_ref) {
                const ref = to_comp.kind.sub_circuit_ref;
                if (targetForRef(project, module.file_id, ref)) |target| {
                    var seen = false;
                    for (reported.items) |id| {
                        if (id.value == to_comp.id.value) seen = true;
                    }
                    if (!seen and !isUnresolved(target) and !hasInputPort(target, conn.to.port)) {
                        try reported.append(allocator, to_comp.id);
                        try reportUnknownInputs(allocator, project, module, to_comp, target, diagnostic_list);
                    }
                }
            }
        }

        // Check source port (output side of target)
        if (findComponent(module, conn.from.component)) |from_comp| {
            if (from_comp.kind == .sub_circuit_ref) {
                const ref = from_comp.kind.sub_circuit_ref;
                if (targetForRef(project, module.file_id, ref)) |target| {
                    if (!isUnresolved(target) and !hasOutputPort(target, conn.from.port)) {
                        const outputs = try portNames(allocator, target.outputs);
                        defer allocator.free(outputs);
                        var d = diagnostics.makeDiagnostic(.E012, toDiagnosticSpan(conn.span));
                        d.message = try diagnostics.unknownPortsMessage(
                            allocator,
                            .output,
                            &.{conn.from.port},
                            ref.name,
                            outputs,
                            outputs,
                            false,
                            false,
                        );
                        try diagnostic_list.append(allocator, d);
                    }
                }
            }
        }
    }

    // An unknown port bound to an undeclared name made no connection for
    // the loop above to meet. Report it in the same round as the E001.
    for (module.undeclared) |undeclared| {
        const to_comp = findComponent(module, undeclared.sink.component) orelse continue;
        if (to_comp.kind != .sub_circuit_ref) continue;
        const target = targetForRef(project, module.file_id, to_comp.kind.sub_circuit_ref) orelse continue;
        if (isUnresolved(target) or hasInputPort(target, undeclared.sink.port)) continue;
        var seen = false;
        for (reported.items) |id| {
            if (id.value == to_comp.id.value) seen = true;
        }
        if (seen) continue;
        try reported.append(allocator, to_comp.id);
        try reportUnknownInputs(allocator, project, module, to_comp, target, diagnostic_list);
    }

    // E013: sub-circuit arity — required inputs not connected
    for (module.components) |component| {
        if (component.kind != .sub_circuit_ref) continue;
        const ref = component.kind.sub_circuit_ref;
        const target = targetForRef(project, module.file_id, ref) orelse continue;
        const alias = ref.name;

        // An input left open on an instance that also names a port the
        // callee does not have is that E012 again, not a second mistake;
        // `required_input` makes the same call for a primitive.
        const unknown = try unknownInputs(allocator, module, component, target);
        defer allocator.free(unknown);
        if (unknown.len > 0) continue;

        for (target.inputs) |target_input| {
            if (hasDriver(module, component.id, target_input.name)) continue;
            // Connected in source to a name that does not exist: E001.
            if (module.hasUndeclaredSource(component.id, target_input.name)) continue;
            const message = try std.fmt.allocPrint(
                allocator,
                "sub-circuit '{s}' is missing required input '{s}'",
                .{ alias, target_input.name },
            );
            var d = diagnostics.makeDiagnostic(.E013, toDiagnosticSpan(component.span));
            d.message = message;
            try diagnostic_list.append(allocator, d);
        }
    }

    // E014: width mismatch on connections crossing a sub_circuit_ref boundary.
    // In-module connections (both endpoints primitive) are handled by
    // lib/validator/passes/port_validation.zig.
    for (module.connections) |conn| {
        const from_comp = findComponent(module, conn.from.component) orelse continue;
        const to_comp = findComponent(module, conn.to.component) orelse continue;
        if (from_comp.kind != .sub_circuit_ref and to_comp.kind != .sub_circuit_ref) continue;

        const from_width = endpointWidth(project, module, from_comp, conn.from.port, .from) orelse continue;
        const to_width = endpointWidth(project, module, to_comp, conn.to.port, .to) orelse continue;
        if (from_width == to_width) continue;

        const message = try std.fmt.allocPrint(
            allocator,
            "width mismatch: source width {d}, destination expects {d}",
            .{ from_width, to_width },
        );
        var d = diagnostics.makeDiagnostic(.E014, toDiagnosticSpan(conn.span));
        d.message = message;
        try diagnostic_list.append(allocator, d);
    }

    // E002: a slice of a sub-circuit output that reads past the port's
    // declared width. The in-module pass leaves these to this one, which
    // can look the port up in the callee.
    for (module.connections) |conn| {
        const to_comp = findComponent(module, conn.to.component) orelse continue;
        const slice = switch (to_comp.kind) {
            .slice => |s| s,
            else => continue,
        };
        if (slice.lo >= slice.hi) continue;
        const from_comp = findComponent(module, conn.from.component) orelse continue;
        if (from_comp.kind != .sub_circuit_ref) continue;
        const source_width = endpointWidth(project, module, from_comp, conn.from.port, .from) orelse continue;
        if (slice.hi <= source_width) continue;

        const message = try std.fmt.allocPrint(
            allocator,
            "slice range [{d}..{d}) exceeds source width {d}",
            .{ slice.lo, slice.hi, source_width },
        );
        var d = diagnostics.makeDiagnostic(.E002, toDiagnosticSpan(to_comp.span));
        d.message = message;
        try diagnostic_list.append(allocator, d);
    }

    // W002: sub-circuit output never read by parent
    for (module.components) |component| {
        if (component.kind != .sub_circuit_ref) continue;
        const ref = component.kind.sub_circuit_ref;
        const target = targetForRef(project, module.file_id, ref) orelse continue;
        const alias = ref.name;

        for (target.outputs) |target_output| {
            var used = false;
            for (module.connections) |conn| {
                if (conn.from.component.value == component.id.value and
                    std.mem.eql(u8, conn.from.port, target_output.name))
                {
                    used = true;
                    break;
                }
            }
            if (!used) {
                const message = try std.fmt.allocPrint(
                    allocator,
                    "output '{s}' of sub-circuit '{s}' is never read",
                    .{ target_output.name, alias },
                );
                var d = diagnostics.makeDiagnostic(.W002, toDiagnosticSpan(component.span));
                d.message = message;
                try diagnostic_list.append(allocator, d);
            }
        }
    }
}
