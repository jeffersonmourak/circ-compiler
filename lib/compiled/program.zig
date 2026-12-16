//! CHIP, the Circ Hardware Intermediate Program: a circuit flattened into
//! operations over value slots, ordered so each runs after its inputs. It is
//! the compiled engine's program. The compiler builds it (`compile.zig`) and
//! writes it into the artifact as the `circ.program.v0` custom section; the
//! runtime decodes it and runs it (`machine.zig`).
//!
//! The encoding is little-endian and unaligned:
//!
//!   magic "CHIP", version u8
//!   u32 x 8: components, slots, operations, extra words, blocks, memories,
//!            root inputs, reserved (zero)
//!   per component: slot u32, width u8, flags u8
//!   per operation: op u8, width u8, dst u32, a u32, b u32
//!   per extra word: u32
//!   per block: start u32, end u32, loop u8, site u32
//!   per memory: component u32, ram u8, address width u8, data width u8,
//!               addr u32, din u32, we u32, clk u32, read operation u32
//!   per root input: component u32
//!   per memory, per root input: sample u8
const std = @import("std");

pub const SECTION_NAME = "circ.program.v0";
/// Circ Hardware Intermediate Program.
pub const MAGIC: [4]u8 = .{ 'C', 'H', 'I', 'P' };
pub const VERSION: u8 = 1;
const HEADER_LEN: usize = 5 + 8 * 4;

/// Slot 0 is never written: it reads as undefined, and an unconnected port
/// reads it.
pub const UNDEFINED_SLOT: u32 = 0;

pub const Op = enum(u8) {
    /// dst = not a
    not_ = 0,
    /// dst = a and b
    and_ = 1,
    /// dst = a >> b, cut to the operation's width
    slice = 2,
    /// dst = `b` operands joined, low operand first; `a` indexes `extra`,
    /// which holds a (slot, width) pair per operand
    concat = 3,
    /// dst = the dominant state of `b` drivers; `a` indexes `extra`, which
    /// holds one slot per driver. A defined high bit of any driver wins; the
    /// other bits come from the last driver.
    dom = 4,
    /// dst = the word memory `b` holds at the address in slot `a`
    memrd = 5,
};

pub const Ins = struct {
    op: Op,
    width: u8,
    dst: u32,
    a: u32,
    b: u32,
};

/// A run of operations. A straight block runs once, in order. A loop block
/// is one feedback loop: it runs until no slot changes.
pub const Block = struct {
    start: u32,
    end: u32,
    loop: bool,
    /// A component inside the block, for a diagnostic to name.
    site: u32,
};

pub const Mem = struct {
    comp: u32,
    ram: bool,
    addr_width: u8,
    width: u8,
    addr: u32,
    din: u32,
    we: u32,
    clk: u32,
    /// The memory's own `memrd` operation, re-run when a cell changes.
    read_op: u32,
};

/// A component is an input pin.
pub const FLAG_INPUT: u8 = 1;
/// The host may drive it: an input pin with no driver.
pub const FLAG_SETTABLE: u8 = 2;

/// How a ram samples one port when a step of a given root input both raises
/// its clock and changes that port. See `compile.zig` for the rule.
pub const Sample = enum(u2) {
    /// Every change of the port reaches the ram before the clock can rise.
    after = 0,
    /// No change of the port can reach the ram until the clock has risen.
    before = 1,
    /// Either may come first: the event engine's answer depends on path
    /// delays this engine does not model.
    race = 2,
};

pub const SAMPLE_WE_SHIFT: u3 = 0;
pub const SAMPLE_ADDR_SHIFT: u3 = 2;
pub const SAMPLE_DIN_SHIFT: u3 = 4;

pub const Program = struct {
    slot_count: u32,
    slot_of: []const u32,
    widths: []const u8,
    flags: []const u8,
    ins: []const Ins,
    extra: []const u32,
    blocks: []const Block,
    mems: []const Mem,
    inputs: []const u32,
    /// `mems.len * inputs.len` packed `Sample` triples, memory-major.
    samples: []const u8,

    pub fn componentCount(self: Program) usize {
        return self.slot_of.len;
    }
};

pub const DecodeError = error{ InvalidProgram, OutOfMemory };

pub fn encode(alloc: std.mem.Allocator, p: Program) ![]u8 {
    var out: std.ArrayList(u8) = .{};
    errdefer out.deinit(alloc);
    const w = out.writer(alloc);
    try w.writeAll(&MAGIC);
    try w.writeByte(VERSION);
    for ([_]usize{ p.slot_of.len, p.slot_count, p.ins.len, p.extra.len, p.blocks.len, p.mems.len, p.inputs.len, 0 }) |n| {
        try w.writeInt(u32, @intCast(n), .little);
    }
    for (p.slot_of, p.widths, p.flags) |slot, width, flags| {
        try w.writeInt(u32, slot, .little);
        try w.writeByte(width);
        try w.writeByte(flags);
    }
    for (p.ins) |ins| {
        try w.writeByte(@intFromEnum(ins.op));
        try w.writeByte(ins.width);
        try w.writeInt(u32, ins.dst, .little);
        try w.writeInt(u32, ins.a, .little);
        try w.writeInt(u32, ins.b, .little);
    }
    for (p.extra) |word| try w.writeInt(u32, word, .little);
    for (p.blocks) |block| {
        try w.writeInt(u32, block.start, .little);
        try w.writeInt(u32, block.end, .little);
        try w.writeByte(@intFromBool(block.loop));
        try w.writeInt(u32, block.site, .little);
    }
    for (p.mems) |mem| {
        try w.writeInt(u32, mem.comp, .little);
        try w.writeByte(@intFromBool(mem.ram));
        try w.writeByte(mem.addr_width);
        try w.writeByte(mem.width);
        for ([_]u32{ mem.addr, mem.din, mem.we, mem.clk, mem.read_op }) |x| try w.writeInt(u32, x, .little);
    }
    for (p.inputs) |comp| try w.writeInt(u32, comp, .little);
    try w.writeAll(p.samples);
    return out.toOwnedSlice(alloc);
}

const Cursor = struct {
    bytes: []const u8,
    at: usize = 0,

    fn byte(self: *Cursor) DecodeError!u8 {
        if (self.at >= self.bytes.len) return error.InvalidProgram;
        defer self.at += 1;
        return self.bytes[self.at];
    }

    fn word(self: *Cursor) DecodeError!u32 {
        if (self.bytes.len - self.at < 4) return error.InvalidProgram;
        defer self.at += 4;
        return std.mem.readInt(u32, self.bytes[self.at..][0..4], .little);
    }
};

/// Decode and check a CHIP program. The bytes come from a host, so every index is
/// checked here once and the interpreter runs without bounds tests of its own.
/// The slices are allocated from `alloc`; an arena frees them together.
pub fn decode(alloc: std.mem.Allocator, bytes: []const u8) DecodeError!Program {
    if (bytes.len < HEADER_LEN) return error.InvalidProgram;
    if (!std.mem.eql(u8, bytes[0..4], &MAGIC) or bytes[4] != VERSION) return error.InvalidProgram;
    var c = Cursor{ .bytes = bytes, .at = 5 };
    const n_comps = try c.word();
    const n_slots = try c.word();
    const n_ins = try c.word();
    const n_extra = try c.word();
    const n_blocks = try c.word();
    const n_mems = try c.word();
    const n_inputs = try c.word();
    _ = try c.word();

    // The counts are checked against the bytes that remain before anything
    // is allocated, so a forged header cannot ask for gigabytes.
    const need: u64 = @as(u64, n_comps) * 6 + @as(u64, n_ins) * 14 + @as(u64, n_extra) * 4 +
        @as(u64, n_blocks) * 13 + @as(u64, n_mems) * 27 + @as(u64, n_inputs) * 4 + @as(u64, n_mems) * n_inputs;
    if (need != bytes.len - c.at) return error.InvalidProgram;
    if (n_slots == 0 or n_slots > n_comps + n_ins + 1) return error.InvalidProgram;

    const slot_of = try alloc.alloc(u32, n_comps);
    const widths = try alloc.alloc(u8, n_comps);
    const flags = try alloc.alloc(u8, n_comps);
    for (slot_of, widths, flags) |*slot, *width, *flag| {
        slot.* = try c.word();
        width.* = try c.byte();
        flag.* = try c.byte();
        if (slot.* >= n_slots or width.* == 0 or width.* > 64) return error.InvalidProgram;
    }

    const ins = try alloc.alloc(Ins, n_ins);
    for (ins) |*i| {
        const op = std.meta.intToEnum(Op, try c.byte()) catch return error.InvalidProgram;
        i.* = .{ .op = op, .width = try c.byte(), .dst = try c.word(), .a = try c.word(), .b = try c.word() };
        if (i.width == 0 or i.width > 64) return error.InvalidProgram;
        if (i.dst == UNDEFINED_SLOT or i.dst >= n_slots) return error.InvalidProgram;
    }
    const extra = try alloc.alloc(u32, n_extra);
    for (extra) |*word| word.* = try c.word();

    for (ins) |i| switch (i.op) {
        .not_ => if (i.a >= n_slots) return error.InvalidProgram,
        .and_ => if (i.a >= n_slots or i.b >= n_slots) return error.InvalidProgram,
        .slice => if (i.a >= n_slots or i.b > 63) return error.InvalidProgram,
        .concat => {
            if (@as(u64, i.a) + @as(u64, i.b) * 2 > n_extra) return error.InvalidProgram;
            var k: u32 = 0;
            var total: u32 = 0;
            while (k < i.b) : (k += 1) {
                const width = extra[i.a + 2 * k + 1];
                if (extra[i.a + 2 * k] >= n_slots or width == 0 or width > 64) return error.InvalidProgram;
                total += width;
            }
            if (total > 64) return error.InvalidProgram;
        },
        .dom => {
            if (@as(u64, i.a) + i.b > n_extra) return error.InvalidProgram;
            for (extra[i.a .. i.a + i.b]) |slot| if (slot >= n_slots) return error.InvalidProgram;
        },
        .memrd => if (i.a >= n_slots or i.b >= n_mems) return error.InvalidProgram,
    };

    const blocks = try alloc.alloc(Block, n_blocks);
    var next: u32 = 0;
    for (blocks) |*block| {
        block.* = .{ .start = try c.word(), .end = try c.word(), .loop = (try c.byte()) != 0, .site = try c.word() };
        // Blocks tile the operations in order, so each operation runs once.
        if (block.start != next or block.end <= block.start or block.end > n_ins) return error.InvalidProgram;
        if (block.site >= n_comps) return error.InvalidProgram;
        next = block.end;
    }
    if (next != n_ins) return error.InvalidProgram;

    const mems = try alloc.alloc(Mem, n_mems);
    for (mems, 0..) |*mem, index| {
        mem.* = .{
            .comp = try c.word(),
            .ram = (try c.byte()) != 0,
            .addr_width = try c.byte(),
            .width = try c.byte(),
            .addr = try c.word(),
            .din = try c.word(),
            .we = try c.word(),
            .clk = try c.word(),
            .read_op = try c.word(),
        };
        if (mem.comp >= n_comps or mem.addr_width == 0 or mem.addr_width > 16) return error.InvalidProgram;
        if (mem.width == 0 or mem.width > 64) return error.InvalidProgram;
        if (mem.addr >= n_slots or mem.din >= n_slots or mem.we >= n_slots or mem.clk >= n_slots) return error.InvalidProgram;
        if (mem.read_op >= n_ins) return error.InvalidProgram;
        const read = ins[mem.read_op];
        if (read.op != .memrd or read.b != index) return error.InvalidProgram;
    }

    const inputs = try alloc.alloc(u32, n_inputs);
    for (inputs) |*comp| {
        comp.* = try c.word();
        if (comp.* >= n_comps) return error.InvalidProgram;
    }
    const samples = try alloc.dupe(u8, bytes[c.at..]);
    for (samples) |packed_samples| {
        inline for (.{ SAMPLE_WE_SHIFT, SAMPLE_ADDR_SHIFT, SAMPLE_DIN_SHIFT }) |shift| {
            if ((packed_samples >> shift) & 3 == 3) return error.InvalidProgram;
        }
    }

    return .{
        .slot_count = n_slots,
        .slot_of = slot_of,
        .widths = widths,
        .flags = flags,
        .ins = ins,
        .extra = extra,
        .blocks = blocks,
        .mems = mems,
        .inputs = inputs,
        .samples = samples,
    };
}

pub fn widthMask(width: u8) u64 {
    return if (width >= 64) ~@as(u64, 0) else (@as(u64, 1) << @intCast(width)) - 1;
}

const t = std.testing;

const sample_program = Program{
    .slot_count = 4,
    .slot_of = &.{ 1, 2, 3, 3 },
    .widths = &.{ 1, 1, 1, 1 },
    .flags = &.{ FLAG_INPUT | FLAG_SETTABLE, FLAG_INPUT | FLAG_SETTABLE, 0, 0 },
    .ins = &.{.{ .op = .and_, .width = 1, .dst = 3, .a = 1, .b = 2 }},
    .extra = &.{},
    .blocks = &.{.{ .start = 0, .end = 1, .loop = false, .site = 2 }},
    .mems = &.{},
    .inputs = &.{ 0, 1 },
    .samples = &.{},
};

test "program: encode and decode round-trip" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const bytes = try encode(arena.allocator(), sample_program);
    const back = try decode(arena.allocator(), bytes);
    try t.expectEqual(sample_program.slot_count, back.slot_count);
    try t.expectEqualSlices(u32, sample_program.slot_of, back.slot_of);
    try t.expectEqualSlices(u8, sample_program.flags, back.flags);
    try t.expectEqual(sample_program.ins[0], back.ins[0]);
    try t.expectEqual(sample_program.blocks[0], back.blocks[0]);
    try t.expectEqualSlices(u32, sample_program.inputs, back.inputs);
}

test "program: decode refuses every truncation and a slot out of range" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const bytes = try encode(arena.allocator(), sample_program);
    for (0..bytes.len) |len| {
        try t.expectError(error.InvalidProgram, decode(arena.allocator(), bytes[0..len]));
    }
    var bad = sample_program;
    bad.ins = &.{.{ .op = .and_, .width = 1, .dst = 3, .a = 1, .b = 9 }};
    try t.expectError(error.InvalidProgram, decode(arena.allocator(), try encode(arena.allocator(), bad)));
    bad = sample_program;
    bad.blocks = &.{.{ .start = 0, .end = 2, .loop = false, .site = 2 }};
    try t.expectError(error.InvalidProgram, decode(arena.allocator(), try encode(arena.allocator(), bad)));
}
