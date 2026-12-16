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

fn hasDriverComponent(module: *const ir.Module, component_id: ir.ComponentId) bool {
    for (module.components) |component| {
        if (component.id.value == component_id.value) return true;
    }
    return false;
}

fn drivenByUndeclared(module: *const ir.Module, output_name: []const u8) bool {
    for (module.components) |component| {
        if (component.kind != .primitive or component.kind.primitive != .output_pin) continue;
        const name = component.instance_name orelse continue;
        if (!std.mem.eql(u8, name, output_name)) continue;
        if (module.hasUndeclaredSource(component.id, "in")) return true;
    }
    return false;
}

/// E007 is retired. The grammar gives every `output` a driver expression,
/// so a pin is undriven only when that expression names nothing, and E001
/// reports the name. The check stays as a guard: an output that reaches
/// here undriven for any other reason is a resolver bug, and E007 says so
/// instead of letting it compile.
pub fn run(
    allocator: std.mem.Allocator,
    module: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    for (module.outputs) |output_pin| {
        if (hasDriverComponent(module, output_pin.driver.component)) continue;
        // The declaration names a driver that does not exist. E001 reports
        // the name; "no assigned driver" would contradict the source.
        if (drivenByUndeclared(module, output_pin.name)) continue;
        const message = try std.fmt.allocPrint(allocator, "output '{s}' has no assigned driver", .{output_pin.name});
        var diagnostic = diagnostics.makeDiagnostic(.E007, toDiagnosticSpan(output_pin.span));
        diagnostic.message = message;
        try diagnostic_list.append(allocator, diagnostic);
    }
}
