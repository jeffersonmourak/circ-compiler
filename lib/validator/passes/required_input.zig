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

fn hasDriver(module: *const ir.Module, component_id: ir.ComponentId, port: []const u8) bool {
    for (module.connections) |connection| {
        if (connection.to.component.value == component_id.value and std.mem.eql(u8, connection.to.port, port)) {
            return true;
        }
    }
    return false;
}

/// True when a connection reaches `component` under a port name it does
/// not have. `port_validation` reports that once, with the real inputs.
fn hasUnknownInput(module: *const ir.Module, component: ir.Component, inputs: []const []const u8) bool {
    for (module.connections) |connection| {
        if (connection.to.component.value != component.id.value) continue;
        var known = false;
        for (inputs) |input| {
            if (std.mem.eql(u8, input, connection.to.port)) known = true;
        }
        if (!known) return true;
    }
    // A port bound to an undeclared name makes no connection, but the
    // source still names it.
    for (module.undeclared) |ref| {
        if (ref.sink.component.value != component.id.value) continue;
        var known = false;
        for (inputs) |input| {
            if (std.mem.eql(u8, input, ref.sink.port)) known = true;
        }
        if (!known) return true;
    }
    return false;
}

pub fn run(
    allocator: std.mem.Allocator,
    module: *const ir.Module,
    diagnostic_list: *diagnostics.DiagnosticList,
) !void {
    for (module.components) |component| {
        // Every input of a fixed-port kind is required.
        const required_ports = (ir.fixedPorts(component.kind) orelse continue).inputs;

        // An input left open on an instance that also names a port it does
        // not have is that E002 again, not a second mistake: the E002
        // lists the inputs to write, and says so when the instance is
        // short of them. The instance is reported once.
        if (hasUnknownInput(module, component, required_ports)) continue;

        for (required_ports) |port| {
            if (hasDriver(module, component.id, port)) continue;
            // The source does connect this input, to a name that does not
            // exist. That is the E001 for the name, not an open input.
            if (module.hasUndeclaredSource(component.id, port)) continue;
            const message = try std.fmt.allocPrint(allocator, "required input '{s}' is unconnected", .{port});
            var diagnostic = diagnostics.makeDiagnostic(.E004, toDiagnosticSpan(component.span));
            diagnostic.message = message;
            try diagnostic_list.append(allocator, diagnostic);
        }
    }
}
