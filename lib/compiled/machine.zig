//! The compiled engine's interpreter: it runs a CHIP program (`program.zig`).
//!
//! A machine holds one (value, defined) pair per slot and runs the program's
//! operations in order. After a host drives a pin it settles: it re-runs the
//! operations whose inputs changed, a loop block until nothing in it changes,
//! and then writes any ram whose clock rose. What it leaves is the settled
//! value of every signal. Nothing between two settled states exists here: no
//! delays, no glitches, no event queue.
//!
//! Two things can go wrong, and `strict` decides what happens then.
//!
//! - A loop does not converge within the work budget (an oscillator).
//! - A ram's clock rises in the same step that changes what it would store,
//!   and the program cannot tell which came first (`program.Sample.race`).
//!
//! Strict: the step fails with `error.Fault`, `fault` names the place, and
//! the machine refuses further work until it is rebuilt.
//!
//! Not strict: the machine records one warning per place and continues with
//! the affected values undefined: the loop's signals, or the ram cells the
//! write could have reached. PROVISIONAL: this undefined-value behavior is a
//! placeholder the maintainer may replace (DOCS/decisions/compiled-engine.md).
const std = @import("std");
const program = @import("program.zig");

const Program = program.Program;
const Op = program.Op;
const widthMask = program.widthMask;

pub const FaultKind = enum(u8) {
    /// A ram's clock edge raced the data it would store.
    ram_race = 1,
    /// A feedback loop did not settle.
    no_converge = 2,
};

pub const Fault = struct {
    kind: FaultKind,
    /// The ram, or a component inside the loop.
    comp: u32,
    /// The loop's operation count; zero for a ram.
    size: u32 = 0,
};

pub const Value = struct { value: u64, defined: u64 };

pub const Error = error{ Fault, OutOfMemory };

/// Operations one loop block may run in one settle before it counts as not
/// converging: the event engine's own settle budget (Circuit.MAX_SETTLE_WORK).
pub const MAX_LOOP_WORK: u32 = 1_000_000;
/// Ram writes that keep raising further clocks, bounded the same way.
const MAX_WRITE_ROUNDS: u32 = 1024;
const NO_CAUSE: u32 = std.math.maxInt(u32);

const Ins = struct { op: Op, dst: u32, a: u32, b: u32, mask: u64 };

pub const MemState = struct {
    values: []u64,
    defined: []u64,
    /// The clock as the last settle left it.
    clk: Value = .{ .value = 0, .defined = 0 },
    /// The ports as the last settle left them: what a write samples when the
    /// clock rises before they change.
    we: Value = .{ .value = 0, .defined = 0 },
    addr: Value = .{ .value = 0, .defined = 0 },
    din: Value = .{ .value = 0, .defined = 0 },
};

pub const Machine = struct {
    alloc: std.mem.Allocator,
    program: Program,
    strict: bool,
    v: []u64,
    d: []u64,
    ins: []Ins,
    /// The operations that read each slot.
    fan_start: []u32,
    fan: []u32,
    /// One bit per operation: its inputs changed since it last ran.
    dirty: []u64,
    mems: []MemState,
    /// Root-input index of each component, or `NO_CAUSE`.
    input_index: []u32,
    /// The root input the settle in progress was caused by.
    cause: u32 = NO_CAUSE,
    /// Set by a strict fault; the machine then refuses further work.
    fault: ?Fault = null,
    /// Places a non-strict machine has warned about, each once.
    warnings: std.ArrayList(Fault) = .{},
    /// Faults a lenient machine has met, repeats included.
    race_reports: u64 = 0,
    loop_reports: u64 = 0,
    /// Operations run since the machine was built.
    work: u64 = 0,

    /// Build a machine over a decoded program. `alloc` is expected to be an
    /// arena: nothing is freed piecemeal.
    pub fn init(alloc: std.mem.Allocator, prog: Program, strict: bool) error{OutOfMemory}!Machine {
        const n_ops = prog.ins.len;
        const v = try alloc.alloc(u64, prog.slot_count);
        const d = try alloc.alloc(u64, prog.slot_count);
        @memset(v, 0);
        @memset(d, 0);

        const ins = try alloc.alloc(Ins, n_ops);
        for (ins, prog.ins) |*out, in| out.* = .{ .op = in.op, .dst = in.dst, .a = in.a, .b = in.b, .mask = widthMask(in.width) };

        const fan_start = try alloc.alloc(u32, prog.slot_count + 1);
        @memset(fan_start, 0);
        var total: u32 = 0;
        for (prog.ins) |in| {
            var it = Reads.init(in, prog.extra);
            while (it.next()) |slot| {
                fan_start[slot + 1] += 1;
                total += 1;
            }
        }
        for (1..prog.slot_count + 1) |i| fan_start[i] += fan_start[i - 1];
        const fan = try alloc.alloc(u32, total);
        const fill = try alloc.dupe(u32, fan_start[0..prog.slot_count]);
        for (prog.ins, 0..) |in, index| {
            var it = Reads.init(in, prog.extra);
            while (it.next()) |slot| {
                fan[fill[slot]] = @intCast(index);
                fill[slot] += 1;
            }
        }

        // Every operation runs once on the first settle.
        const dirty = try alloc.alloc(u64, n_ops / 64 + 1);
        @memset(dirty, 0);
        for (0..n_ops) |i| dirty[i >> 6] |= @as(u64, 1) << @intCast(i & 63);

        const mems = try alloc.alloc(MemState, prog.mems.len);
        for (mems, prog.mems) |*state, mem| {
            const words = @as(usize, 1) << @intCast(mem.addr_width);
            state.* = .{ .values = try alloc.alloc(u64, words), .defined = try alloc.alloc(u64, words) };
            @memset(state.values, 0);
            @memset(state.defined, 0);
        }

        const input_index = try alloc.alloc(u32, prog.slot_of.len);
        @memset(input_index, NO_CAUSE);
        for (prog.inputs, 0..) |comp, index| input_index[comp] = @intCast(index);

        return .{
            .alloc = alloc,
            .program = prog,
            .strict = strict,
            .v = v,
            .d = d,
            .ins = ins,
            .fan_start = fan_start,
            .fan = fan,
            .dirty = dirty,
            .mems = mems,
            .input_index = input_index,
        };
    }

    pub fn read(self: *const Machine, comp: u32) Value {
        const slot = self.program.slot_of[comp];
        return .{ .value = self.v[slot], .defined = self.d[slot] };
    }

    /// True for a pin the host may drive.
    pub fn settable(self: *const Machine, comp: u32) bool {
        return (self.program.flags[comp] & program.FLAG_SETTABLE) != 0;
    }

    /// Drive a root input and settle. Precondition: `settable(comp)`.
    pub fn drive(self: *Machine, comp: u32, value: u64, defined: u64) Error!void {
        if (self.fault != null) return error.Fault;
        const slot = self.program.slot_of[comp];
        const nd = defined & widthMask(self.program.widths[comp]);
        const nv = value & nd;
        if (self.v[slot] != nv or self.d[slot] != nd) {
            self.v[slot] = nv;
            self.d[slot] = nd;
            self.markFan(slot);
        }
        self.cause = self.input_index[comp];
        try self.settle();
    }

    /// Settle whatever is pending. A machine is settled after every `drive`,
    /// so this does work only before the first one.
    pub fn run(self: *Machine) Error!void {
        if (self.fault != null) return error.Fault;
        self.cause = NO_CAUSE;
        try self.settle();
    }

    /// The memory index of a component, or null when it is not a memory.
    pub fn memoryIndex(self: *const Machine, comp: u32) ?u32 {
        for (self.program.mems, 0..) |mem, index| {
            if (mem.comp == comp) return @intCast(index);
        }
        return null;
    }

    /// Re-present a memory's output after a host changed its cells, and settle.
    pub fn memoryChanged(self: *Machine, index: u32) Error!void {
        if (self.fault != null) return error.Fault;
        self.mark(self.program.mems[index].read_op);
        self.cause = NO_CAUSE;
        try self.settle();
    }

    inline fn mark(self: *Machine, op: u32) void {
        self.dirty[op >> 6] |= @as(u64, 1) << @intCast(op & 63);
    }

    inline fn markFan(self: *Machine, slot: u32) void {
        for (self.fan[self.fan_start[slot]..self.fan_start[slot + 1]]) |op| self.mark(op);
    }

    /// Run one operation. True when its slot changed.
    inline fn exec(self: *Machine, index: usize) bool {
        const ins = self.ins[index];
        const v = self.v;
        const d = self.d;
        var nv: u64 = undefined;
        var nd: u64 = undefined;
        switch (ins.op) {
            .not_ => {
                nd = d[ins.a] & ins.mask;
                nv = ~v[ins.a] & nd;
            },
            .and_ => {
                // High where both are high; defined there and wherever
                // either input is a defined low.
                const high = v[ins.a] & d[ins.a] & v[ins.b] & d[ins.b];
                const low = (~v[ins.a] & d[ins.a]) | (~v[ins.b] & d[ins.b]);
                nv = high & ins.mask;
                nd = (high | low) & ins.mask;
            },
            .slice => {
                nd = (d[ins.a] >> @intCast(ins.b)) & ins.mask;
                nv = (v[ins.a] >> @intCast(ins.b)) & nd;
            },
            .concat => {
                const extra = self.program.extra;
                nv = 0;
                nd = 0;
                var shift: u32 = 0;
                var k: u32 = 0;
                while (k < ins.b) : (k += 1) {
                    const slot = extra[ins.a + 2 * k];
                    const width: u8 = @intCast(extra[ins.a + 2 * k + 1]);
                    const m = widthMask(width);
                    nv |= (v[slot] & d[slot] & m) << @intCast(shift);
                    nd |= (d[slot] & m) << @intCast(shift);
                    shift += width;
                }
                nv &= ins.mask;
                nd &= ins.mask;
            },
            .dom => {
                var locked: u64 = 0;
                var last_v: u64 = 0;
                var last_d: u64 = 0;
                for (self.program.extra[ins.a .. ins.a + ins.b]) |slot| {
                    locked |= v[slot] & d[slot];
                    last_v = v[slot];
                    last_d = d[slot];
                }
                nv = (locked | (last_v & last_d)) & ins.mask;
                nd = (locked | last_d) & ins.mask;
            },
            .memrd => {
                const mem = self.program.mems[ins.b];
                const m = widthMask(mem.addr_width);
                if ((d[ins.a] & m) != m) {
                    nv = 0;
                    nd = 0;
                } else {
                    const cell: usize = @intCast(v[ins.a] & m);
                    nv = self.mems[ins.b].values[cell];
                    nd = self.mems[ins.b].defined[cell];
                }
            },
        }
        if (v[ins.dst] == nv and d[ins.dst] == nd) return false;
        v[ins.dst] = nv;
        d[ins.dst] = nd;
        return true;
    }

    /// Run the pending operations of one block, lowest first, and at most
    /// `limit` of them. Returns how many ran. Inside a loop an operation may
    /// mark an earlier one; the caller sweeps again until a sweep runs nothing.
    fn sweepBlock(self: *Machine, start: u32, end: u32, limit: u32) u32 {
        var ran: u32 = 0;
        const first: usize = start >> 6;
        const last: usize = (end - 1) >> 6;
        var w = first;
        while (w <= last) : (w += 1) {
            while (true) {
                var bits = self.dirty[w];
                if (w == first) bits &= ~@as(u64, 0) << @intCast(start & 63);
                if (w == last and (end & 63) != 0) bits &= (@as(u64, 1) << @intCast(end & 63)) - 1;
                if (bits == 0) break;
                if (ran >= limit) return ran;
                const bit: u6 = @intCast(@ctz(bits));
                self.dirty[w] &= ~(@as(u64, 1) << bit);
                const index = (w << 6) | bit;
                ran += 1;
                if (self.exec(index)) self.markFan(self.ins[index].dst);
            }
        }
        return ran;
    }

    fn sweep(self: *Machine) Error!void {
        for (self.program.blocks) |block| {
            if (!block.loop) {
                self.work += self.sweepBlock(block.start, block.end, std.math.maxInt(u32));
                continue;
            }
            var spent: u32 = 0;
            while (true) {
                const ran = self.sweepBlock(block.start, block.end, MAX_LOOP_WORK - spent);
                if (ran == 0) break;
                self.work += ran;
                spent += ran;
                if (spent < MAX_LOOP_WORK) continue;
                try self.report(.{ .kind = .no_converge, .comp = block.site, .size = block.end - block.start });
                // PROVISIONAL (see the file comment): the loop's signals
                // become undefined and the machine goes on.
                for (block.start..block.end) |index| {
                    const dst = self.ins[index].dst;
                    if (self.d[dst] != 0) {
                        self.v[dst] = 0;
                        self.d[dst] = 0;
                        self.markFan(dst);
                    }
                }
                for (block.start..block.end) |index| {
                    self.dirty[index >> 6] &= ~(@as(u64, 1) << @intCast(index & 63));
                }
                break;
            }
        }
    }

    /// A strict machine stops; a lenient one notes the place once.
    fn report(self: *Machine, fault: Fault) Error!void {
        if (self.strict) {
            self.fault = fault;
            return error.Fault;
        }
        switch (fault.kind) {
            .ram_race => self.race_reports += 1,
            .no_converge => self.loop_reports += 1,
        }
        for (self.warnings.items) |seen| {
            if (seen.kind == fault.kind and seen.comp == fault.comp) return;
        }
        try self.warnings.append(self.alloc, fault);
    }

    fn slotValue(self: *const Machine, slot: u32) Value {
        return .{ .value = self.v[slot], .defined = self.d[slot] };
    }

    fn settle(self: *Machine) Error!void {
        var round: u32 = 0;
        while (true) : (round += 1) {
            try self.sweep();
            var wrote = false;
            for (self.program.mems, self.mems, 0..) |mem, *state, mem_index| {
                if (!mem.ram) continue;
                const now = self.slotValue(mem.clk);
                // A rising edge is a defined low followed by a defined high.
                const rising = (now.value & now.defined & 1) == 1 and (state.clk.defined & 1) == 1 and (state.clk.value & 1) == 0;
                state.clk = now;
                if (!rising) continue;
                if (try self.write(mem, state, @intCast(mem_index), round)) {
                    self.mark(mem.read_op);
                    wrote = true;
                }
            }
            if (!wrote) break;
            if (round >= MAX_WRITE_ROUNDS) {
                try self.report(.{ .kind = .no_converge, .comp = self.program.mems[0].comp });
                break;
            }
        }
        for (self.program.mems, self.mems) |mem, *state| {
            state.we = self.slotValue(mem.we);
            state.addr = self.slotValue(mem.addr);
            state.din = self.slotValue(mem.din);
        }
    }

    /// One port's sample for a write: its value before the step, its value
    /// after, or null when the two differ and either could have been stored.
    fn sample(how: program.Sample, before: Value, after: Value) ?Value {
        if (before.value == after.value and before.defined == after.defined) return after;
        return switch (how) {
            .after => after,
            .before => before,
            .race => null,
        };
    }

    /// Store on a rising clock. True when a cell changed.
    fn write(self: *Machine, mem: program.Mem, state: *MemState, mem_index: u32, round: u32) Error!bool {
        // The compiler worked out, per root input, whether each port settles
        // before the clock can rise or cannot move until it has. A step with
        // any other cause (a host write to a memory, a clock raised by an
        // earlier write of this settle) has no such bound.
        var how: [3]program.Sample = .{ .race, .race, .race };
        if (round == 0 and self.cause != NO_CAUSE) {
            const packed_samples = self.program.samples[mem_index * self.program.inputs.len + self.cause];
            how[0] = @enumFromInt((packed_samples >> program.SAMPLE_WE_SHIFT) & 3);
            how[1] = @enumFromInt((packed_samples >> program.SAMPLE_ADDR_SHIFT) & 3);
            how[2] = @enumFromInt((packed_samples >> program.SAMPLE_DIN_SHIFT) & 3);
        }
        const addr_mask = widthMask(mem.addr_width);
        const data_mask = widthMask(mem.width);
        const we_after = self.slotValue(mem.we);
        const addr_after = self.slotValue(mem.addr);
        const din_after = self.slotValue(mem.din);

        race: {
            const we = sample(how[0], state.we, we_after) orelse break :race;
            if ((we.value & we.defined & 1) != 1) return false;
            const addr = sample(how[1], state.addr, addr_after) orelse break :race;
            const din = sample(how[2], state.din, din_after) orelse break :race;
            if ((addr.defined & addr_mask) != addr_mask) return false;
            const cell: usize = @intCast(addr.value & addr_mask);
            const nd = din.defined & data_mask;
            const nv = din.value & nd;
            if (state.values[cell] == nv and state.defined[cell] == nd) return false;
            state.values[cell] = nv;
            state.defined[cell] = nd;
            return true;
        }

        try self.report(.{ .kind = .ram_race, .comp = mem.comp });
        // PROVISIONAL (see the file comment): every cell the write could
        // have reached becomes undefined.
        var changed = false;
        for ([_]Value{ state.addr, addr_after }) |addr| {
            if ((addr.defined & addr_mask) != addr_mask) continue;
            const cell: usize = @intCast(addr.value & addr_mask);
            if (state.defined[cell] == 0) continue;
            state.values[cell] = 0;
            state.defined[cell] = 0;
            changed = true;
        }
        return changed;
    }
};

/// The slots one operation reads, without allocating.
const Reads = struct {
    ins: program.Ins,
    extra: []const u32,
    at: u32 = 0,

    fn init(ins: program.Ins, extra: []const u32) Reads {
        return .{ .ins = ins, .extra = extra };
    }

    fn next(self: *Reads) ?u32 {
        defer self.at += 1;
        return switch (self.ins.op) {
            .not_, .slice, .memrd => if (self.at == 0) self.ins.a else null,
            .and_ => switch (self.at) {
                0 => self.ins.a,
                1 => self.ins.b,
                else => null,
            },
            .dom => if (self.at < self.ins.b) self.extra[self.ins.a + self.at] else null,
            .concat => if (self.at < self.ins.b) self.extra[self.ins.a + 2 * self.at] else null,
        };
    }
};

const t = std.testing;
const compile = @import("compile.zig");

fn machineOf(arena: std.mem.Allocator, nodes: []const compile.Node, edges: []const compile.Edge, strict: bool) !Machine {
    const built = try compile.build(arena, nodes, edges);
    // Through the encoding, as the runtime receives it.
    const decoded = try program.decode(arena, try program.encode(arena, built));
    return Machine.init(arena, decoded, strict);
}

test "machine: an and gate settles with three-valued inputs" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const nodes = [_]compile.Node{ .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 }, .{ .kind = 2, .width = 1 }, .{ .kind = 5, .width = 1 } };
    const edges = [_]compile.Edge{ .{ .from = 0, .to = 2, .port = 1 }, .{ .from = 1, .to = 2, .port = 2 }, .{ .from = 2, .to = 3, .port = 0 } };
    var m = try machineOf(arena.allocator(), &nodes, &edges, true);
    try t.expectEqual(Value{ .value = 0, .defined = 0 }, m.read(3));
    try m.drive(0, 0, 1);
    // A defined low decides an and, whatever the other input is.
    try t.expectEqual(Value{ .value = 0, .defined = 1 }, m.read(3));
    try m.drive(0, 1, 1);
    try t.expectEqual(Value{ .value = 0, .defined = 0 }, m.read(3));
    try m.drive(1, 1, 1);
    try t.expectEqual(Value{ .value = 1, .defined = 1 }, m.read(3));
}

// in -> and.a; and -> not -> and.b: the output chases its own complement.
const oscillator_nodes = [_]compile.Node{ .{ .kind = 0, .width = 1 }, .{ .kind = 2, .width = 1 }, .{ .kind = 1, .width = 1 }, .{ .kind = 5, .width = 1 } };
const oscillator_edges = [_]compile.Edge{
    .{ .from = 0, .to = 1, .port = 1 }, .{ .from = 2, .to = 1, .port = 2 },
    .{ .from = 1, .to = 2, .port = 0 }, .{ .from = 1, .to = 3, .port = 0 },
};

test "machine: a strict machine stops at an oscillator and names it" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var m = try machineOf(arena.allocator(), &oscillator_nodes, &oscillator_edges, true);
    try m.drive(0, 0, 1);
    try t.expectEqual(Value{ .value = 0, .defined = 1 }, m.read(3));
    try t.expectError(error.Fault, m.drive(0, 1, 1));
    try t.expectEqual(FaultKind.no_converge, m.fault.?.kind);
    try t.expectEqual(@as(u32, 2), m.fault.?.size);
    try t.expect(m.fault.?.comp == 1 or m.fault.?.comp == 2);
    try t.expectError(error.Fault, m.drive(0, 0, 1));
}

test "machine: a lenient machine warns once and leaves the loop undefined" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var m = try machineOf(arena.allocator(), &oscillator_nodes, &oscillator_edges, false);
    try m.drive(0, 0, 1);
    try m.drive(0, 1, 1);
    try t.expectEqual(@as(usize, 1), m.warnings.items.len);
    try t.expectEqual(Value{ .value = 0, .defined = 0 }, m.read(3));
    // The loop recovers when its input stops it, and warns no second time.
    try m.drive(0, 0, 1);
    try t.expectEqual(Value{ .value = 0, .defined = 1 }, m.read(3));
    try m.drive(0, 1, 1);
    try t.expectEqual(@as(usize, 1), m.warnings.items.len);
}

// clk(0) drives ram.clk and, through one not, ram.din's and gate, so one
// step of clk raises the clock and changes din along paths that overlap.
// we(1), addr(2), d(3). din = and(d, clk).
const race_nodes = [_]compile.Node{
    .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 },
    .{ .kind = 2, .width = 1 }, .{ .kind = 1, .width = 1 }, .{ .kind = 1, .width = 1 }, .{ .kind = 9, .width = 1, .aux = 1 },
    .{ .kind = 5, .width = 1 },
};
// ram.clk = not(not(clk)) arrives at 10; ram.din = and(d, clk) arrives at 5.
const settled_edges = [_]compile.Edge{
    .{ .from = 0, .to = 5, .port = 0 }, .{ .from = 5, .to = 6, .port = 0 }, .{ .from = 6, .to = 7, .port = 7 },
    .{ .from = 3, .to = 4, .port = 1 }, .{ .from = 0, .to = 4, .port = 2 }, .{ .from = 4, .to = 7, .port = 5 },
    .{ .from = 1, .to = 7, .port = 6 }, .{ .from = 2, .to = 7, .port = 4 }, .{ .from = 7, .to = 8, .port = 0 },
};

test "machine: data that settles before the edge is stored as it settles" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var m = try machineOf(arena.allocator(), &race_nodes, &settled_edges, true);
    try m.drive(0, 0, 1);
    try m.drive(1, 1, 1);
    try m.drive(2, 0, 1);
    try m.drive(3, 1, 1);
    try m.drive(0, 1, 1);
    try t.expectEqual(Value{ .value = 1, .defined = 1 }, m.read(8));
}

// The same parts with the delays swapped: ram.clk = and(d, clk) arrives at
// 5 with a single path, ram.din = not(not(clk)) at 10.
const late_edges = [_]compile.Edge{
    .{ .from = 0, .to = 5, .port = 0 }, .{ .from = 5, .to = 6, .port = 0 }, .{ .from = 6, .to = 7, .port = 5 },
    .{ .from = 3, .to = 4, .port = 1 }, .{ .from = 0, .to = 4, .port = 2 }, .{ .from = 4, .to = 7, .port = 7 },
    .{ .from = 1, .to = 7, .port = 6 }, .{ .from = 2, .to = 7, .port = 4 }, .{ .from = 7, .to = 8, .port = 0 },
};

test "machine: data that moves after the edge is stored as it was" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var m = try machineOf(arena.allocator(), &race_nodes, &late_edges, true);
    try m.drive(0, 0, 1);
    try m.drive(1, 1, 1);
    try m.drive(2, 0, 1);
    try m.drive(3, 1, 1);
    try m.drive(0, 1, 1);
    // din was 0 before the step and is 1 after it; the edge came first.
    try t.expectEqual(Value{ .value = 0, .defined = 1 }, m.read(8));
}

// ram.clk = and(clk, not(not(clk))) has paths of 5 and 15 from clk, and
// ram.din = not(not(clk)) arrives at 10, between them.
const racing_nodes = [_]compile.Node{
    .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 }, .{ .kind = 0, .width = 1 }, .{ .kind = 1, .width = 1 },
    .{ .kind = 1, .width = 1 }, .{ .kind = 1, .width = 1 }, .{ .kind = 2, .width = 1 }, .{ .kind = 9, .width = 1, .aux = 1 },
    .{ .kind = 5, .width = 1 },
};
const racing_edges = [_]compile.Edge{
    .{ .from = 0, .to = 3, .port = 0 }, .{ .from = 5, .to = 7, .port = 5 },
    .{ .from = 0, .to = 4, .port = 0 }, .{ .from = 4, .to = 5, .port = 0 },
    .{ .from = 0, .to = 6, .port = 1 }, .{ .from = 5, .to = 6, .port = 2 }, .{ .from = 6, .to = 7, .port = 7 },
    .{ .from = 1, .to = 7, .port = 6 }, .{ .from = 2, .to = 7, .port = 4 }, .{ .from = 7, .to = 8, .port = 0 },
};

test "machine: a race is a fault when strict and an undefined cell when not" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var strict = try machineOf(arena.allocator(), &racing_nodes, &racing_edges, true);
    var lenient = try machineOf(arena.allocator(), &racing_nodes, &racing_edges, false);
    for ([_]*Machine{ &strict, &lenient }) |m| {
        try m.drive(0, 0, 1);
        try m.drive(1, 1, 1);
        try m.drive(2, 0, 1);
    }
    // Give the cell a value so that losing it shows.
    const mem = lenient.memoryIndex(7).?;
    lenient.mems[mem].values[0] = 1;
    lenient.mems[mem].defined[0] = 1;
    try lenient.memoryChanged(mem);
    try t.expectEqual(Value{ .value = 1, .defined = 1 }, lenient.read(8));

    try t.expectError(error.Fault, strict.drive(0, 1, 1));
    try t.expectEqual(Fault{ .kind = .ram_race, .comp = 7 }, strict.fault.?);

    try lenient.drive(0, 1, 1);
    try t.expectEqual(@as(usize, 1), lenient.warnings.items.len);
    try t.expectEqual(Fault{ .kind = .ram_race, .comp = 7 }, lenient.warnings.items[0]);
    try t.expectEqual(Value{ .value = 0, .defined = 0 }, lenient.read(8));
}
