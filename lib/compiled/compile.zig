//! Builds a CHIP program (Circ Hardware Intermediate Program, `program.zig`)
//! from a flat topology.
//!
//! The gates of the source stay the single source of truth: nothing here
//! recognises a latch or a flip-flop. The pass does four things.
//!
//! 1. A pin, wire, led or output pin with one driver of its own width holds
//!    no value of its own: it shares its driver's slot.
//! 2. Every other component becomes one operation.
//! 3. Operations are ordered so each runs after its inputs. Operations that
//!    feed one another form a loop block, which the machine runs until no
//!    slot changes.
//! 4. Inside a loop block the order is the event engine's own: operations
//!    are sorted by the earliest time a change at a root input can reach
//!    them, counted in that engine's delays. A loop can settle in more than
//!    one state, and this order picks the state the event engine picks on
//!    every circuit the side-by-side test runs. It is a heuristic, not a
//!    proof (DOCS/compiled-engine.md).
const std = @import("std");
const program = @import("program.zig");

const Program = program.Program;
const Ins = program.Ins;
const Sample = program.Sample;

const NONE: u32 = std.math.maxInt(u32);
/// A latest arrival that no finite time bounds: the path crosses a loop.
const UNBOUNDED: u32 = NONE - 1;

// The topology's kind and port bytes (lib/topology/format.zig, never
// renumbered).
const KIND_INPUT_PIN: u8 = 0;
const KIND_NOT: u8 = 1;
const KIND_AND: u8 = 2;
const KIND_WIRE: u8 = 3;
const KIND_LED: u8 = 4;
const KIND_OUTPUT_PIN: u8 = 5;
const KIND_SLICE: u8 = 6;
const KIND_CONCAT: u8 = 7;
const KIND_ROM: u8 = 8;
const KIND_RAM: u8 = 9;
const PORT_A: u8 = 1;
const PORT_B: u8 = 2;
const PORT_ADDR: u8 = 4;
const PORT_DIN: u8 = 5;
const PORT_WE: u8 = 6;
const PORT_CLK: u8 = 7;

// The event engine's delays (lib/circuit.zig PROPAGATION_DELAY and
// WIRE_PROPAGATION_DELAY). They order loops and bound ram sampling; the
// machine itself has no notion of time.
const GATE_DELAY: u32 = 5;
const WIRE_DELAY: u32 = 1;

/// One component. `aux` is a slice's low bit or a memory's address width.
pub const Node = struct { kind: u8, width: u8, aux: u8 = 0 };
/// One connection between components, by position.
pub const Edge = struct { from: u32, to: u32, port: u8 };

pub const Error = error{ InvalidTopology, OutOfMemory };

/// Parse a `circ.topology.v0.min` payload and build its program. Everything
/// is allocated from `arena`.
pub fn fromMin(arena: std.mem.Allocator, payload: []const u8) Error!Program {
    if (payload.len < 13 or !std.mem.eql(u8, payload[0..4], "CIRC")) return error.InvalidTopology;
    const n_nodes = std.mem.readInt(u32, payload[5..9], .little);
    const n_edges = std.mem.readInt(u32, payload[9..13], .little);
    if (@as(u64, n_nodes) * 6 + @as(u64, n_edges) * 9 > payload.len) return error.InvalidTopology;
    const nodes = try arena.alloc(Node, n_nodes);
    const edges = try arena.alloc(Edge, n_edges);
    var ids = std.AutoHashMap(u32, u32).init(arena);
    try ids.ensureTotalCapacity(n_nodes);
    var at: usize = 13;
    for (nodes, 0..) |*node, index| {
        if (payload.len - at < 6) return error.InvalidTopology;
        const id = std.mem.readInt(u32, payload[at..][0..4], .little);
        node.* = .{ .kind = payload[at + 4], .width = payload[at + 5] };
        at += 6;
        const aux_len: usize = switch (node.kind) {
            KIND_SLICE => 2,
            KIND_ROM, KIND_RAM => 1,
            else => 0,
        };
        if (payload.len - at < aux_len) return error.InvalidTopology;
        if (aux_len != 0) node.aux = payload[at];
        at += aux_len;
        if (ids.contains(id)) return error.InvalidTopology;
        ids.putAssumeCapacity(id, @intCast(index));
    }
    for (edges) |*edge| {
        if (payload.len - at < 9) return error.InvalidTopology;
        edge.* = .{
            .from = ids.get(std.mem.readInt(u32, payload[at..][0..4], .little)) orelse return error.InvalidTopology,
            .to = ids.get(std.mem.readInt(u32, payload[at + 4 ..][0..4], .little)) orelse return error.InvalidTopology,
            .port = payload[at + 8],
        };
        at += 9;
    }
    return build(arena, nodes, edges);
}

/// A graph in compressed rows: the neighbours of `i` are
/// `items[start[i]..start[i + 1]]`.
const Rows = struct {
    start: []u32,
    items: []u32,

    fn of(self: Rows, i: u32) []u32 {
        return self.items[self.start[i]..self.start[i + 1]];
    }

    /// Rows keyed by `key(pair)`, holding `value(pair)`, in pair order.
    fn init(arena: std.mem.Allocator, n: u32, pairs: []const [2]u32, key: u1) !Rows {
        const start = try arena.alloc(u32, n + 1);
        @memset(start, 0);
        for (pairs) |pair| start[pair[key] + 1] += 1;
        for (1..n + 1) |i| start[i] += start[i - 1];
        const items = try arena.alloc(u32, pairs.len);
        const fill = try arena.dupe(u32, start[0..n]);
        for (pairs) |pair| {
            items[fill[pair[key]]] = pair[1 - key];
            fill[pair[key]] += 1;
        }
        return .{ .start = start, .items = items };
    }
};

/// Strongly connected components of a graph given by its successor rows.
/// `groups.of(g)` lists the members of group `g`; groups come out sinks
/// first, so walking them from the last to the first is a topological order.
const Scc = struct {
    group_of: []u32,
    groups: Rows,
    count: u32,

    fn find(arena: std.mem.Allocator, n: u32, succ: Rows) !Scc {
        const index = try arena.alloc(u32, n);
        const low = try arena.alloc(u32, n);
        const group_of = try arena.alloc(u32, n);
        const on_stack = try arena.alloc(bool, n);
        @memset(index, NONE);
        @memset(group_of, NONE);
        @memset(on_stack, false);
        var stack: std.ArrayList(u32) = .{};
        var call: std.ArrayList([2]u32) = .{};
        var members: std.ArrayList(u32) = .{};
        var starts: std.ArrayList(u32) = .{};
        var next_index: u32 = 0;
        var count: u32 = 0;
        // Tarjan's algorithm with its own stack: a circuit's depth would
        // overflow the native one.
        for (0..n) |root| {
            if (index[root] != NONE) continue;
            try call.append(arena, .{ @intCast(root), 0 });
            while (call.items.len > 0) {
                const top = &call.items[call.items.len - 1];
                const v = top[0];
                if (top[1] == 0) {
                    index[v] = next_index;
                    low[v] = next_index;
                    next_index += 1;
                    try stack.append(arena, v);
                    on_stack[v] = true;
                }
                const out = succ.of(v);
                if (top[1] < out.len) {
                    const w = out[top[1]];
                    top[1] += 1;
                    if (index[w] == NONE) {
                        try call.append(arena, .{ w, 0 });
                    } else if (on_stack[w]) {
                        low[v] = @min(low[v], index[w]);
                    }
                    continue;
                }
                if (low[v] == index[v]) {
                    try starts.append(arena, @intCast(members.items.len));
                    while (true) {
                        const w = stack.pop().?;
                        on_stack[w] = false;
                        group_of[w] = count;
                        try members.append(arena, w);
                        if (w == v) break;
                    }
                    count += 1;
                }
                _ = call.pop();
                if (call.items.len > 0) {
                    const parent = call.items[call.items.len - 1][0];
                    low[parent] = @min(low[parent], low[v]);
                }
            }
        }
        try starts.append(arena, @intCast(members.items.len));
        return .{ .group_of = group_of, .groups = .{ .start = starts.items, .items = members.items }, .count = count };
    }

    /// A group is a loop when it has several members, or one that feeds itself.
    fn isLoop(self: Scc, group: u32, succ: Rows) bool {
        const members = self.groups.of(group);
        if (members.len > 1) return true;
        for (succ.of(members[0])) |w| if (w == members[0]) return true;
        return false;
    }
};

const Builder = struct {
    arena: std.mem.Allocator,
    nodes: []const Node,
    edges: []const Edge,
    /// Edge indices into each node, in connection order.
    drivers: Rows,
    /// Successor nodes of each node.
    succ: Rows,
    slot_of: []u32,
    alias_to: []u32,
    slot_count: u32 = 1,
    ins: std.ArrayList(Ins) = .{},
    /// The component each operation stands for, and its arrival time.
    op_comp: std.ArrayList(u32) = .{},
    op_arrival: std.ArrayList(u32) = .{},
    extra: std.ArrayList(u32) = .{},

    /// What a change at this node costs in the event engine. A boundary pin
    /// folded into its driver costs nothing (Circuit.foldBoundaryPins).
    fn delay(self: *const Builder, i: u32) u32 {
        return switch (self.nodes[i].kind) {
            KIND_INPUT_PIN => if (self.alias_to[i] != NONE) 0 else GATE_DELAY,
            KIND_NOT, KIND_AND, KIND_ROM, KIND_RAM => GATE_DELAY,
            else => WIRE_DELAY,
        };
    }

    /// The earliest time a change at any of `sources` reaches each node.
    fn earliest(self: *const Builder, sources: []const u32) ![]u32 {
        const n: u32 = @intCast(self.nodes.len);
        const time = try self.arena.alloc(u32, n);
        @memset(time, NONE);
        const Entry = struct { time: u32, node: u32 };
        const Queue = std.PriorityQueue(Entry, void, struct {
            fn order(_: void, a: Entry, b: Entry) std.math.Order {
                return std.math.order(a.time, b.time);
            }
        }.order);
        var queue = Queue.init(self.arena, {});
        for (sources) |source| {
            time[source] = 0;
            try queue.add(.{ .time = 0, .node = source });
        }
        while (queue.removeOrNull()) |entry| {
            if (entry.time != time[entry.node]) continue;
            for (self.succ.of(entry.node)) |next| {
                const candidate = entry.time + self.delay(next);
                if (candidate < time[next]) {
                    time[next] = candidate;
                    try queue.add(.{ .time = candidate, .node = next });
                }
            }
        }
        return time;
    }

    /// The latest time a change at `source` can still reach each node:
    /// the longest path, or `UNBOUNDED` once the path crosses a loop.
    fn latest(self: *const Builder, source: u32, scc: Scc, time: []u32) void {
        @memset(time, NONE);
        time[source] = 0;
        var group = scc.count;
        while (group > 0) {
            group -= 1;
            const members = scc.groups.of(group);
            if (scc.isLoop(group, self.succ)) {
                var reached = false;
                for (members) |member| {
                    for (self.drivers.of(member)) |edge| {
                        const from = self.edges[edge].from;
                        if (scc.group_of[from] != group and time[from] != NONE) reached = true;
                    }
                }
                if (reached) for (members) |member| {
                    time[member] = UNBOUNDED;
                };
                continue;
            }
            const node = members[0];
            if (node == source) continue;
            var best: u32 = NONE;
            for (self.drivers.of(node)) |edge| {
                const from = time[self.edges[edge].from];
                if (from == NONE) continue;
                const candidate = if (from == UNBOUNDED) UNBOUNDED else from + self.delay(node);
                best = if (best == NONE) candidate else @max(best, candidate);
            }
            time[node] = best;
        }
    }

    /// The slot a port reads. No driver reads the undefined slot; several
    /// drivers get a slot of their own holding their dominant state.
    fn port(self: *Builder, node: u32, want: ?u8, width: u8, arrival: []const u32) !u32 {
        var count: u32 = 0;
        var one: u32 = program.UNDEFINED_SLOT;
        var first_arrival: u32 = NONE;
        for (self.drivers.of(node)) |edge_index| {
            const edge = self.edges[edge_index];
            if (want != null and edge.port != want.?) continue;
            count += 1;
            one = self.slot_of[edge.from];
            first_arrival = @min(first_arrival, arrival[edge.from]);
        }
        if (count <= 1) return one;
        const slot = self.slot_count;
        self.slot_count += 1;
        try self.dominant(slot, node, want, width, first_arrival);
        return slot;
    }

    fn dominant(self: *Builder, dst: u32, node: u32, want: ?u8, width: u8, arrival: u32) !void {
        const start: u32 = @intCast(self.extra.items.len);
        var count: u32 = 0;
        for (self.drivers.of(node)) |edge_index| {
            const edge = self.edges[edge_index];
            if (want != null and edge.port != want.?) continue;
            try self.extra.append(self.arena, self.slot_of[edge.from]);
            count += 1;
        }
        try self.emit(.{ .op = .dom, .width = width, .dst = dst, .a = start, .b = count }, node, arrival);
    }

    /// A memory port takes its last driver, as `Circuit.connect` does.
    fn memoryDriver(self: *const Builder, node: u32, want: u8) ?u32 {
        var found: ?u32 = null;
        for (self.drivers.of(node)) |edge_index| {
            const edge = self.edges[edge_index];
            if (edge.port == want) found = edge.from;
        }
        return found;
    }

    fn memorySlot(self: *const Builder, node: u32, want: u8) u32 {
        return if (self.memoryDriver(node, want)) |from| self.slot_of[from] else program.UNDEFINED_SLOT;
    }

    fn emit(self: *Builder, ins: Ins, comp: u32, arrival: u32) !void {
        try self.ins.append(self.arena, ins);
        try self.op_comp.append(self.arena, comp);
        try self.op_arrival.append(self.arena, arrival);
    }
};

fn isRelay(kind: u8) bool {
    return kind == KIND_INPUT_PIN or kind == KIND_WIRE or kind == KIND_LED or kind == KIND_OUTPUT_PIN;
}

/// Build the program of a topology. Everything is allocated from `arena`.
pub fn build(arena: std.mem.Allocator, nodes: []const Node, edges: []const Edge) Error!Program {
    const n: u32 = @intCast(nodes.len);
    for (nodes) |node| {
        if (node.kind > KIND_RAM or node.width == 0 or node.width > 64) return error.InvalidTopology;
        if ((node.kind == KIND_ROM or node.kind == KIND_RAM) and (node.aux == 0 or node.aux > 16)) return error.InvalidTopology;
        if (node.kind == KIND_SLICE and @as(u32, node.aux) + node.width > 64) return error.InvalidTopology;
    }
    const pairs = try arena.alloc([2]u32, edges.len);
    const index_pairs = try arena.alloc([2]u32, edges.len);
    for (edges, 0..) |edge, index| {
        if (edge.from >= n or edge.to >= n) return error.InvalidTopology;
        pairs[index] = .{ edge.from, edge.to };
        index_pairs[index] = .{ @intCast(index), edge.to };
    }

    var b = Builder{
        .arena = arena,
        .nodes = nodes,
        .edges = edges,
        .drivers = try Rows.init(arena, n, index_pairs, 1),
        .succ = try Rows.init(arena, n, pairs, 0),
        .slot_of = try arena.alloc(u32, n),
        .alias_to = try arena.alloc(u32, n),
    };

    // 1. Relays share their driver's slot.
    for (0..n) |index| {
        const i: u32 = @intCast(index);
        const ds = b.drivers.of(i);
        b.alias_to[i] = NONE;
        if (!isRelay(nodes[i].kind) or ds.len != 1) continue;
        const from = edges[ds[0]].from;
        if (nodes[from].width == nodes[i].width) b.alias_to[i] = from;
    }
    @memset(b.slot_of, NONE);
    for (0..n) |index| {
        const i: u32 = @intCast(index);
        var root = i;
        var hops: u32 = 0;
        while (b.alias_to[root] != NONE and hops < n) : (hops += 1) root = b.alias_to[root];
        if (hops >= n) {
            // Relays that drive one another in a ring have no driver to
            // share: each keeps a slot and an operation of its own.
            root = i;
            b.alias_to[i] = NONE;
        }
        if (b.slot_of[root] == NONE) {
            b.slot_of[root] = b.slot_count;
            b.slot_count += 1;
        }
        b.slot_of[i] = b.slot_of[root];
    }

    var inputs: std.ArrayList(u32) = .{};
    const flags = try arena.alloc(u8, n);
    const widths = try arena.alloc(u8, n);
    for (0..n) |index| {
        const i: u32 = @intCast(index);
        widths[i] = nodes[i].width;
        flags[i] = 0;
        if (nodes[i].kind != KIND_INPUT_PIN) continue;
        flags[i] = program.FLAG_INPUT;
        if (b.drivers.of(i).len == 0) {
            flags[i] |= program.FLAG_SETTABLE;
            try inputs.append(arena, i);
        }
    }
    const arrival = try b.earliest(inputs.items);

    // 2. One operation per remaining component.
    var mems: std.ArrayList(program.Mem) = .{};
    for (0..n) |index| {
        const i: u32 = @intCast(index);
        const node = nodes[i];
        const dst = b.slot_of[i];
        switch (node.kind) {
            KIND_INPUT_PIN, KIND_WIRE, KIND_LED, KIND_OUTPUT_PIN => {
                if (b.alias_to[i] != NONE or b.drivers.of(i).len == 0) continue;
                try b.dominant(dst, i, null, node.width, arrival[i]);
            },
            KIND_NOT => try b.emit(.{ .op = .not_, .width = node.width, .dst = dst, .a = try b.port(i, null, node.width, arrival), .b = 0 }, i, arrival[i]),
            KIND_AND => try b.emit(.{
                .op = .and_,
                .width = node.width,
                .dst = dst,
                .a = try b.port(i, PORT_A, node.width, arrival),
                .b = try b.port(i, PORT_B, node.width, arrival),
            }, i, arrival[i]),
            KIND_SLICE => try b.emit(.{ .op = .slice, .width = node.width, .dst = dst, .a = try b.port(i, null, node.width, arrival), .b = node.aux }, i, arrival[i]),
            KIND_CONCAT => {
                // The port byte of a concat's connection is its operand index.
                const start: u32 = @intCast(b.extra.items.len);
                var count: u32 = 0;
                var total: u32 = 0;
                var operand: u32 = 0;
                find: while (true) : (operand += 1) {
                    for (b.drivers.of(i)) |edge_index| {
                        const edge = edges[edge_index];
                        if (edge.port != operand) continue;
                        try b.extra.append(arena, b.slot_of[edge.from]);
                        try b.extra.append(arena, nodes[edge.from].width);
                        total += nodes[edge.from].width;
                        count += 1;
                        continue :find;
                    }
                    break;
                }
                if (total > 64) return error.InvalidTopology;
                try b.emit(.{ .op = .concat, .width = node.width, .dst = dst, .a = start, .b = count }, i, arrival[i]);
            },
            KIND_ROM, KIND_RAM => {
                const mem_index: u32 = @intCast(mems.items.len);
                try mems.append(arena, .{
                    .comp = i,
                    .ram = node.kind == KIND_RAM,
                    .addr_width = node.aux,
                    .width = node.width,
                    .addr = b.memorySlot(i, PORT_ADDR),
                    .din = b.memorySlot(i, PORT_DIN),
                    .we = b.memorySlot(i, PORT_WE),
                    .clk = b.memorySlot(i, PORT_CLK),
                    .read_op = NONE,
                });
                try b.emit(.{ .op = .memrd, .width = node.width, .dst = dst, .a = mems.items[mem_index].addr, .b = mem_index }, i, arrival[i]);
            },
            else => unreachable,
        }
    }

    // 3. Order the operations.
    const n_ops: u32 = @intCast(b.ins.items.len);
    const producer = try arena.alloc(u32, b.slot_count);
    @memset(producer, NONE);
    for (b.ins.items, 0..) |ins, index| producer[ins.dst] = @intCast(index);
    var op_pairs: std.ArrayList([2]u32) = .{};
    var reads: std.ArrayList(u32) = .{};
    for (b.ins.items, 0..) |ins, index| {
        try readsOf(arena, ins, b.extra.items, &reads);
        for (reads.items) |slot| {
            if (producer[slot] != NONE) try op_pairs.append(arena, .{ producer[slot], @intCast(index) });
        }
    }
    const op_succ = try Rows.init(arena, n_ops, op_pairs.items, 0);
    const scc = try Scc.find(arena, n_ops, op_succ);

    const ordered = try arena.alloc(Ins, n_ops);
    const new_index = try arena.alloc(u32, n_ops);
    var blocks: std.ArrayList(program.Block) = .{};
    var at: u32 = 0;
    var group = scc.count;
    while (group > 0) {
        group -= 1;
        const members = scc.groups.of(group);
        const start = at;
        if (!scc.isLoop(group, op_succ)) {
            ordered[at] = b.ins.items[members[0]];
            new_index[members[0]] = at;
            at += 1;
            const last = if (blocks.items.len > 0) &blocks.items[blocks.items.len - 1] else null;
            if (last != null and !last.?.loop) {
                last.?.end = at;
            } else try blocks.append(arena, .{ .start = start, .end = at, .loop = false, .site = b.op_comp.items[members[0]] });
            continue;
        }
        // 4. The loop's own order: earliest arrival, then source order.
        const Context = struct {
            arrival: []const u32,
            fn before(context: @This(), x: u32, y: u32) bool {
                const ax = context.arrival[x];
                const ay = context.arrival[y];
                return if (ax != ay) ax < ay else x < y;
            }
        };
        std.mem.sort(u32, members, Context{ .arrival = b.op_arrival.items }, Context.before);
        for (members) |member| {
            ordered[at] = b.ins.items[member];
            new_index[member] = at;
            at += 1;
        }
        try blocks.append(arena, .{ .start = start, .end = at, .loop = true, .site = b.op_comp.items[members[0]] });
    }
    for (mems.items) |*mem| {
        for (b.ins.items, 0..) |ins, index| {
            if (ins.op == .memrd and &mems.items[ins.b] == mem) mem.read_op = new_index[index];
        }
    }

    // How each ram samples its ports, per root input.
    const samples = try arena.alloc(u8, mems.items.len * inputs.items.len);
    @memset(samples, 0);
    var any_ram = false;
    for (mems.items) |mem| any_ram = any_ram or mem.ram;
    if (any_ram and inputs.items.len > 0) {
        const node_scc = try Scc.find(arena, n, b.succ);
        const late = try arena.alloc(u32, n);
        for (inputs.items, 0..) |input, input_index| {
            const early = try b.earliest(&.{input});
            b.latest(input, node_scc, late);
            for (mems.items, 0..) |mem, mem_index| {
                if (!mem.ram) continue;
                const clk = b.memoryDriver(mem.comp, PORT_CLK) orelse continue;
                if (early[clk] == NONE) continue;
                var packed_samples: u8 = 0;
                inline for (.{ PORT_WE, PORT_ADDR, PORT_DIN }, .{ program.SAMPLE_WE_SHIFT, program.SAMPLE_ADDR_SHIFT, program.SAMPLE_DIN_SHIFT }) |port_byte, shift| {
                    const sample: Sample = blk: {
                        const driver = b.memoryDriver(mem.comp, port_byte) orelse break :blk .after;
                        if (early[driver] == NONE) break :blk .after;
                        // The ram acts when its clock commits and reads what
                        // has committed by then, that same instant included.
                        if (late[driver] != UNBOUNDED and late[driver] <= early[clk]) break :blk .after;
                        if (late[clk] != UNBOUNDED and early[driver] > late[clk]) break :blk .before;
                        break :blk .race;
                    };
                    packed_samples |= @as(u8, @intFromEnum(sample)) << shift;
                }
                samples[mem_index * inputs.items.len + input_index] = packed_samples;
            }
        }
    }

    return .{
        .slot_count = b.slot_count,
        .slot_of = b.slot_of,
        .widths = widths,
        .flags = flags,
        .ins = ordered,
        .extra = b.extra.items,
        .blocks = blocks.items,
        .mems = mems.items,
        .inputs = inputs.items,
        .samples = samples,
    };
}

/// The slots an operation reads.
pub fn readsOf(alloc: std.mem.Allocator, ins: Ins, extra: []const u32, out: *std.ArrayList(u32)) !void {
    out.clearRetainingCapacity();
    switch (ins.op) {
        .not_, .slice, .memrd => try out.append(alloc, ins.a),
        .and_ => {
            try out.append(alloc, ins.a);
            try out.append(alloc, ins.b);
        },
        .dom => try out.appendSlice(alloc, extra[ins.a .. ins.a + ins.b]),
        .concat => {
            var k: u32 = 0;
            while (k < ins.b) : (k += 1) try out.append(alloc, extra[ins.a + 2 * k]);
        },
    }
}

const t = std.testing;

test "compile: relays share their driver's slot and gates become operations" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    // a, b -> and -> wire -> out
    const nodes = [_]Node{
        .{ .kind = KIND_INPUT_PIN, .width = 1 }, .{ .kind = KIND_INPUT_PIN, .width = 1 },
        .{ .kind = KIND_AND, .width = 1 },       .{ .kind = KIND_WIRE, .width = 1 },
        .{ .kind = KIND_OUTPUT_PIN, .width = 1 },
    };
    const edges = [_]Edge{
        .{ .from = 0, .to = 2, .port = PORT_A }, .{ .from = 1, .to = 2, .port = PORT_B },
        .{ .from = 2, .to = 3, .port = 0 },      .{ .from = 3, .to = 4, .port = 0 },
    };
    const p = try build(arena.allocator(), &nodes, &edges);
    try t.expectEqual(@as(usize, 1), p.ins.len);
    try t.expectEqual(program.Op.and_, p.ins[0].op);
    try t.expectEqual(p.slot_of[2], p.slot_of[3]);
    try t.expectEqual(p.slot_of[2], p.slot_of[4]);
    try t.expectEqualSlices(u32, &.{ 0, 1 }, p.inputs);
    try t.expectEqual(@as(usize, 1), p.blocks.len);
    try t.expect(!p.blocks[0].loop);
}

test "compile: a cross-coupled pair is one loop block" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    // q = not(and(not s, qn)) style ring: two nots feeding each other through ands.
    const nodes = [_]Node{
        .{ .kind = KIND_INPUT_PIN, .width = 1 }, .{ .kind = KIND_AND, .width = 1 },
        .{ .kind = KIND_NOT, .width = 1 },       .{ .kind = KIND_NOT, .width = 1 },
    };
    const edges = [_]Edge{
        .{ .from = 0, .to = 1, .port = PORT_A }, .{ .from = 3, .to = 1, .port = PORT_B },
        .{ .from = 1, .to = 2, .port = 0 },      .{ .from = 2, .to = 3, .port = 0 },
    };
    const p = try build(arena.allocator(), &nodes, &edges);
    try t.expectEqual(@as(usize, 1), p.blocks.len);
    try t.expect(p.blocks[0].loop);
    try t.expectEqual(@as(u32, 3), p.blocks[0].end);
    // Arrival order: the and (5) before the first not (10) before the second (15).
    try t.expectEqual(program.Op.and_, p.ins[0].op);
}

test "compile: a ram clocked beside a register samples before the edge" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    // clk -> ram.clk directly; clk -> not -> not -> ram.din (data two gates later);
    // we -> ram.we; addr -> ram.addr.
    const nodes = [_]Node{
        .{ .kind = KIND_INPUT_PIN, .width = 1 }, .{ .kind = KIND_INPUT_PIN, .width = 1 },
        .{ .kind = KIND_INPUT_PIN, .width = 1 }, .{ .kind = KIND_NOT, .width = 1 },
        .{ .kind = KIND_NOT, .width = 1 },       .{ .kind = KIND_RAM, .width = 1, .aux = 1 },
    };
    const edges = [_]Edge{
        .{ .from = 0, .to = 5, .port = PORT_CLK }, .{ .from = 1, .to = 5, .port = PORT_WE },
        .{ .from = 2, .to = 5, .port = PORT_ADDR }, .{ .from = 0, .to = 3, .port = 0 },
        .{ .from = 3, .to = 4, .port = 0 },         .{ .from = 4, .to = 5, .port = PORT_DIN },
    };
    const p = try build(arena.allocator(), &nodes, &edges);
    try t.expectEqual(@as(usize, 3), p.inputs.len);
    // Stepping clk: din changes after the edge. Stepping we or addr never
    // raises the clock, so nothing is recorded.
    try t.expectEqual(@as(u8, @intFromEnum(Sample.before)) << program.SAMPLE_DIN_SHIFT, p.samples[0]);
    try t.expectEqual(@as(u8, 0), p.samples[1]);
    try t.expectEqual(@as(u8, 0), p.samples[2]);
}
