const std = @import("std");

pub const Span = struct {
    file_id: u32,
    start_line: u32,
    start_col: u32,
    end_line: u32,
    end_col: u32,
};

pub const FileId = struct { value: u32 };
pub const InputId = struct { value: u32 };
pub const OutputId = struct { value: u32 };
pub const ComponentId = struct { value: u32 };
pub const InvalidComponentId = ComponentId{ .value = std.math.maxInt(u32) };

pub const PrimitiveKind = enum {
    and_gate,
    not_gate,
    wire,
    led,
    input_pin,
    output_pin,
};

/// The ports of a component whose port set its kind fixes: the type name
/// as written in source, every input (all are required), every output.
pub const FixedPorts = struct {
    type_name: []const u8,
    inputs: []const []const u8,
    outputs: []const []const u8,
    /// The inputs are interchangeable (`and`'s `a` and `b`), so a
    /// diagnostic may pair misnamed ports with them in order. False where
    /// order would be a guess at meaning (`ram`'s `addr`, `din`, `we`, `clk`).
    symmetric_inputs: bool = false,
};

/// Null for the kinds with no fixed, user-visible port set: sub-circuits
/// (their ports are the callee's pins), unresolved names, and the `slice`
/// and `concat` the resolver synthesizes.
pub fn fixedPorts(kind: ComponentKind) ?FixedPorts {
    const out: []const []const u8 = &.{"out"};
    return switch (kind) {
        .primitive => |primitive| switch (primitive) {
            .and_gate => .{ .type_name = "and", .inputs = &.{ "a", "b" }, .outputs = out, .symmetric_inputs = true },
            .not_gate => .{ .type_name = "not", .inputs = &.{"in"}, .outputs = out },
            .wire => .{ .type_name = "wire", .inputs = &.{"in"}, .outputs = out },
            .led => .{ .type_name = "led", .inputs = &.{"in"}, .outputs = out },
            .output_pin => .{ .type_name = "output", .inputs = &.{"in"}, .outputs = out },
            .input_pin => .{ .type_name = "input", .inputs = &.{}, .outputs = out },
        },
        .memory => |m| switch (m.mode) {
            .rom => .{ .type_name = "rom", .inputs = &.{"addr"}, .outputs = out },
            .ram => .{ .type_name = "ram", .inputs = &.{ "addr", "din", "we", "clk" }, .outputs = out },
        },
        .sub_circuit_ref, .unresolved_name, .slice, .concat => null,
    };
}

pub const UnresolvedRef = struct {
    name: []const u8,
    span: Span,
    /// Set by the project resolver when the call site targets a
    /// parametric sub-circuit (one declared with `<W>` introductions).
    /// When non-null, downstream stages (topology serializer, validator)
    /// follow this directly instead of looking up the alias in the
    /// project's import_table. Each call site gets its own specialized
    /// file id, even when the bindings collide; S7.3 will fold duplicates.
    specialized_target_file: ?FileId = null,
};

pub const Slice = struct {
    lo: u8,
    hi: u8,
};

pub const MemoryMode = enum { rom, ram };

/// A `rom`/`ram` declaration. `data_width` (W) and `addr_width` (A) come
/// from the instance-position `[W, A]` call widths; `Component.width`
/// mirrors `data_width` so single-width consumers see the width of `out`.
/// `arg_count` and `type_width_given` exist only so the validator can
/// report a malformed parameter list without re-reading the AST; when the
/// list is malformed the unresolved widths default to 1 to keep the IR
/// structurally valid until the diagnostic surfaces.
pub const Memory = struct {
    mode: MemoryMode,
    data_width: u8,
    addr_width: u8,
    arg_count: u8,
    type_width_given: bool,
};

pub const ComponentKind = union(enum) {
    primitive: PrimitiveKind,
    sub_circuit_ref: UnresolvedRef,
    unresolved_name: []const u8,
    /// Bit-range extraction component synthesized by the resolver when
    /// lowering AST `.indexed` / `.sliced` SignalSource variants. Carries
    /// the half-open range `[lo, hi)`; the IR `Component.width` field is
    /// set to `hi - lo`. The source feeds in through a regular IR
    /// Connection (`source.out -> slice.in`), so name resolution and
    /// loop detection see slice components like any other primitive.
    slice: Slice,
    /// Bit concatenation synthesized by the resolver when lowering an
    /// AST `.concat` SignalSource. Operand inputs flow through regular
    /// IR Connections with port names `"operand_<i>"`; the destination
    /// width on `Component.width` is the sum of operand widths. The
    /// arity is implicit in how many connections target this concat.
    concat,
    /// Native `rom`/`ram` memory. Ports are heterogeneous in width
    /// (`addr` is A wide, `din`/`out` are W wide, `we`/`clk` are 1), so
    /// width checks go through the validator's per-port helper instead
    /// of `Component.width`.
    memory: Memory,
};

/// One width written at a call site: a literal, or the name of a parameter
/// the enclosing file declares (`or g[W]` inside a parametric body).
pub const WidthArg = union(enum) {
    literal: u8,
    parameter: []const u8,
};

pub const Component = struct {
    id: ComponentId,
    kind: ComponentKind,
    instance_name: ?[]const u8,
    span: Span,
    width: u8 = 1,
    /// The widths the instance was written with (`or g[8]`, `nor[8](...)`),
    /// unresolved. The project resolver binds them to the callee's
    /// parameters when it specializes a parametric sub-circuit.
    call_widths: []const WidthArg = &.{},
};

pub const SignalEndpoint = struct {
    component: ComponentId,
    port: []const u8,
};

pub const PortEndpoint = struct {
    component: ComponentId,
    port: []const u8,
};

pub const Connection = struct {
    from: SignalEndpoint,
    to: PortEndpoint,
    span: Span,
};

pub const InputPin = struct {
    id: InputId,
    name: []const u8,
    component: ComponentId,
    span: Span,
    width: u8 = 1,
};

pub const OutputPin = struct {
    id: OutputId,
    name: []const u8,
    driver: SignalEndpoint,
    span: Span,
    width: u8 = 1,
};

pub const UnresolvedImport = struct {
    alias: []const u8,
    path: []const u8,
    span: Span,
    implicit_builtin: bool = false,
};

pub const ResolvedImport = struct {
    importing_file: FileId,
    alias: []const u8,
    target_file: FileId,
    span: Span,
};

/// What was reading a signal: an instance's port list, or an `output`
/// declaration. The two see different names: an instance reads inputs and
/// instances anywhere in the file; an output reads those and the outputs
/// declared above it.
pub const SignalReader = enum { instance, output };

/// A signal reference the resolver could not bind: `c` or `x.out` where
/// the file gives the reader no such name. No connection is made for it;
/// this record is what lets the validator report the name instead of the
/// input it left open. `sink` is the port the reference was to drive: an
/// instance input, an output's `in`, or the `in`/`operand_<i>` of the
/// slice or concat the reference sits in.
pub const UndeclaredSignal = struct {
    name: []const u8,
    port: []const u8,
    /// Written `name.port`, not a bare `name`.
    dotted: bool,
    span: Span,
    sink: SignalEndpoint,
    /// The binding that names `sink` (`zz=c`), where an unknown port is
    /// reported; the reference's own span for a slice or concat operand.
    sink_span: Span,
    reader: SignalReader,
};

pub const Module = struct {
    file_id: FileId,
    inputs: []const InputPin,
    outputs: []const OutputPin,
    components: []const Component,
    connections: []const Connection,
    imports: []const UnresolvedImport,
    /// References that bound to nothing, in source order of resolution.
    undeclared: []const UndeclaredSignal = &.{},
    /// File id of the AST this module was resolved from. For original
    /// files, equals `file_id`. For specializations, points at the
    /// parametric callee's original file id so import_table lookups and
    /// origin-frame tracking can resolve against the user-written source
    /// instead of the synthetic specialization path.
    source_file_id: ?FileId = null,

    pub fn effectiveSourceFileId(self: Module) FileId {
        return self.source_file_id orelse self.file_id;
    }

    /// True when the source connects `port` of `component` to a name that
    /// does not exist. The port is open, but "unconnected" would be the
    /// wrong report: the E001 for the name is the whole story.
    pub fn hasUndeclaredSource(self: *const Module, component: ComponentId, port: []const u8) bool {
        for (self.undeclared) |ref| {
            if (ref.sink.component.value == component.value and std.mem.eql(u8, ref.sink.port, port)) return true;
        }
        return false;
    }

    /// True when any reference meant for `component` bound to nothing,
    /// whichever port it was for. A concat built from such a reference is
    /// narrower than written, so its width says nothing.
    pub fn hasUndeclaredOperand(self: *const Module, component: ComponentId) bool {
        for (self.undeclared) |ref| {
            if (ref.sink.component.value == component.value) return true;
        }
        return false;
    }
};

pub const Project = struct {
    files: []const Module,
    root_file_id: FileId,
    import_table: []const ResolvedImport,
    file_paths: []const []const u8,
    source_blobs: []const []const u8,
};

test "ir types construct and round-trip fields" {
    const span = Span{
        .file_id = 0,
        .start_line = 1,
        .start_col = 1,
        .end_line = 1,
        .end_col = 12,
    };

    const input_component_id = ComponentId{ .value = 0 };
    const and_component_id = ComponentId{ .value = 1 };

    const components = [_]Component{
        .{
            .id = input_component_id,
            .kind = .{ .primitive = .input_pin },
            .instance_name = "a",
            .span = span,
        },
        .{
            .id = and_component_id,
            .kind = .{ .primitive = .and_gate },
            .instance_name = "gate1",
            .span = span,
        },
    };

    const input_pins = [_]InputPin{
        .{
            .id = .{ .value = 0 },
            .name = "a",
            .component = input_component_id,
            .span = span,
        },
    };

    const output_pins = [_]OutputPin{
        .{
            .id = .{ .value = 0 },
            .name = "result",
            .driver = .{
                .component = and_component_id,
                .port = "out",
            },
            .span = span,
        },
    };

    const connections = [_]Connection{
        .{
            .from = .{
                .component = input_component_id,
                .port = "out",
            },
            .to = .{
                .component = and_component_id,
                .port = "a",
            },
            .span = span,
        },
    };

    const imports = [_]UnresolvedImport{
        .{
            .alias = "dep",
            .path = "dep.circ",
            .span = span,
        },
    };

    const module = Module{
        .file_id = .{ .value = 0 },
        .inputs = &input_pins,
        .outputs = &output_pins,
        .components = &components,
        .connections = &connections,
        .imports = &imports,
    };

    try std.testing.expectEqual(@as(u32, 0), module.file_id.value);
    try std.testing.expectEqual(@as(usize, 2), module.components.len);
    try std.testing.expectEqualStrings("gate1", module.components[1].instance_name.?);
    try std.testing.expectEqual(@as(u32, 1), module.connections[0].to.component.value);
    try std.testing.expectEqualStrings("dep.circ", module.imports[0].path);
}
