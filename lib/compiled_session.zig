//! A compiled-engine machine built from a `FullTopology`, with its root pins
//! and memories resolved by name: what `engine_session.Session` is to the
//! event engine. `--sim --engine=compiled` and the side-by-side test drive
//! circuits through it.
const std = @import("std");
const compiled = @import("compiled");
const engine = @import("circuit");
const engine_session = @import("engine_session");
const full_format = @import("full_format");

pub const PinRef = engine_session.PinRef;
pub const MemRef = engine_session.MemRef;
pub const Fault = compiled.Fault;
pub const Value = compiled.Value;

pub const Error = error{ OutOfMemory, InvalidTopology };

/// The CHIP program of a topology, allocated from `arena`.
pub fn buildProgram(arena: std.mem.Allocator, topology: full_format.FullTopology) Error!compiled.Program {
    var position = std.AutoHashMap(u32, u32).init(arena);
    try position.ensureTotalCapacity(@intCast(topology.components.len));
    const nodes = try arena.alloc(compiled.compile.Node, topology.components.len);
    for (topology.components, nodes, 0..) |comp, *node, index| {
        node.* = .{ .kind = @intFromEnum(comp.kind), .width = comp.width, .aux = switch (comp.aux) {
            .none => 0,
            .slice => |s| s.lo,
            .memory => |m| m.addr_width,
        } };
        if (position.contains(comp.id)) return error.InvalidTopology;
        position.putAssumeCapacity(comp.id, @intCast(index));
    }
    const edges = try arena.alloc(compiled.compile.Edge, topology.connections.len);
    for (topology.connections, edges) |conn, *edge| {
        edge.* = .{
            .from = position.get(conn.from_id) orelse return error.InvalidTopology,
            .to = position.get(conn.to_id) orelse return error.InvalidTopology,
            .port = conn.port,
        };
    }
    return compiled.compile.build(arena, nodes, edges);
}

pub const Session = struct {
    machine: compiled.Machine,
    topology: full_format.FullTopology,
    inputs: []const PinRef,
    outputs: []const PinRef,
    memories: []const MemRef,
    /// Topology id to component position, the machine's own addressing.
    position: std.AutoHashMap(u32, u32),

    /// Everything is allocated from `arena`, the machine's state included.
    /// `topology` must outlive the session.
    pub fn build(arena: std.mem.Allocator, topology: full_format.FullTopology, strict: bool) Error!Session {
        const prog = try buildProgram(arena, topology);
        var position = std.AutoHashMap(u32, u32).init(arena);
        try position.ensureTotalCapacity(@intCast(topology.components.len));
        for (topology.components, 0..) |comp, index| position.putAssumeCapacity(comp.id, @intCast(index));
        const pins = try engine_session.collectPins(arena, topology);
        return .{
            .machine = try compiled.Machine.init(arena, prog, strict),
            .topology = topology,
            .inputs = pins.inputs,
            .outputs = pins.outputs,
            .memories = try engine_session.collectMemories(arena, topology),
            .position = position,
        };
    }

    pub fn findInput(self: *const Session, name: []const u8) ?PinRef {
        return findPin(self.inputs, name);
    }

    pub fn findOutput(self: *const Session, name: []const u8) ?PinRef {
        return findPin(self.outputs, name);
    }

    pub fn findMemory(self: *const Session, name: []const u8) ?MemRef {
        for (self.memories) |mem| {
            if (std.mem.eql(u8, mem.name, name)) return mem;
        }
        return null;
    }

    pub fn read(self: *const Session, component_id: u32) Value {
        return self.machine.read(self.position.get(component_id).?);
    }

    pub fn drive(self: *Session, pin: PinRef, value: u64, defined: u64) compiled.machine.Error!void {
        return self.machine.drive(self.position.get(pin.component_id).?, value, defined);
    }

    /// The cell planes of a memory, canonical like the event engine's.
    pub fn cells(self: *Session, mem: MemRef) *compiled.machine.MemState {
        const index = self.machine.memoryIndex(self.position.get(mem.component_id).?).?;
        return &self.machine.mems[index];
    }

    fn changed(self: *Session, mem: MemRef) compiled.machine.Error!void {
        return self.machine.memoryChanged(self.machine.memoryIndex(self.position.get(mem.component_id).?).?);
    }

    /// Replace-all load of a raw image; `out` follows and the circuit settles.
    /// A rejected image leaves the cells untouched.
    pub fn applyImage(self: *Session, mem: MemRef, bytes: []const u8) !usize {
        if (self.machine.fault != null) return error.Fault;
        const state = self.cells(mem);
        const words = try engine.memimage.decode(bytes, mem.data_width, mem.addr_width, state.values, state.defined);
        try self.changed(mem);
        return words;
    }

    /// Export every cell as a raw image. `buf` must hold a full image.
    pub fn storeImage(self: *Session, mem: MemRef, buf: []u8) usize {
        const state = self.cells(mem);
        return engine.memimage.encode(state.values, state.defined, mem.data_width, buf);
    }

    pub fn writeWord(self: *Session, mem: MemRef, addr: usize, value: u64, defined: u64) compiled.machine.Error!void {
        if (self.machine.fault != null) return error.Fault;
        const state = self.cells(mem);
        const mask = compiled.program.widthMask(mem.data_width);
        state.defined[addr] = defined & mask;
        state.values[addr] = value & defined & mask;
        try self.changed(mem);
    }

    pub fn clear(self: *Session, mem: MemRef) compiled.machine.Error!void {
        if (self.machine.fault != null) return error.Fault;
        const state = self.cells(mem);
        @memset(state.values, 0);
        @memset(state.defined, 0);
        try self.changed(mem);
    }

    /// One line (no newline) that names the place of a fault and what to do.
    pub fn writeFault(self: *const Session, writer: anytype, fault: Fault) !void {
        switch (fault.kind) {
            .ram_race => {
                try writer.writeAll("ram '");
                try self.writePlace(writer, fault.comp);
                try writer.writeAll("': its clock rose in the same step that changed what it stores, and the compiled engine cannot tell which came first; use the event engine");
            },
            .no_converge => {
                if (fault.size == 0) {
                    try writer.writeAll("ram '");
                    try self.writePlace(writer, fault.comp);
                    try writer.writeAll("': its writes keep raising a clock and never settle; use the event engine");
                    return;
                }
                try writer.print("a loop of {d} gates at '", .{fault.size});
                try self.writePlace(writer, fault.comp);
                try writer.writeAll("' did not settle; use the event engine");
            },
        }
    }

    /// A component's instance path: the aliases that lead to it, then its name.
    pub fn writePlace(self: *const Session, writer: anytype, position: u32) !void {
        const comp = self.topology.components[position];
        for (comp.origin) |frame| try writer.print("{s}.", .{frame.alias});
        if (comp.name.len != 0) {
            try writer.writeAll(comp.name);
        } else {
            try writer.print("#{d}", .{comp.id});
        }
    }
};

fn findPin(pins: []const PinRef, name: []const u8) ?PinRef {
    for (pins) |pin| {
        if (std.mem.eql(u8, pin.name, name)) return pin;
    }
    return null;
}

const t = std.testing;

test "compiled session drives a circuit by name and names a fault's place" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const origin = [_]full_format.OriginFrame{.{ .alias = "osc", .subcircuit = "ring", .target_file = 1 }};
    // en -> and.a; and -> not -> and.b; and -> out.
    const components = [_]full_format.FullComponentRecord{
        .{ .id = 10, .kind = .input_pin, .width = 1, .name = "en", .origin = &.{} },
        .{ .id = 11, .kind = .and_gate, .width = 1, .name = "g", .origin = &origin },
        .{ .id = 12, .kind = .not_gate, .width = 1, .name = "n", .origin = &origin },
        .{ .id = 13, .kind = .output_pin, .width = 1, .name = "out", .origin = &.{} },
    };
    const connections = [_]full_format.FullConnectionRecord{
        .{ .from_id = 10, .to_id = 11, .port = @intFromEnum(full_format.PortName.a) },
        .{ .from_id = 12, .to_id = 11, .port = @intFromEnum(full_format.PortName.b) },
        .{ .from_id = 11, .to_id = 12, .port = @intFromEnum(full_format.PortName.in) },
        .{ .from_id = 11, .to_id = 13, .port = @intFromEnum(full_format.PortName.in) },
    };
    var session = try Session.build(arena.allocator(), .{ .components = &components, .connections = &connections }, true);
    const en = session.findInput("en").?;
    const out = session.findOutput("out").?;
    try session.drive(en, 0, 1);
    try t.expectEqual(Value{ .value = 0, .defined = 1 }, session.read(out.component_id));
    try t.expectError(error.Fault, session.drive(en, 1, 1));

    var buf: std.ArrayList(u8) = .{};
    defer buf.deinit(t.allocator);
    try session.writeFault(buf.writer(t.allocator), session.machine.fault.?);
    try t.expectEqualStrings("a loop of 2 gates at 'osc.g' did not settle; use the event engine", buf.items);
}
