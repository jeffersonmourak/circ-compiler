const std = @import("std");
const diagnostics = @import("diagnostics");
const codes = @import("codes");
const Span = diagnostics.Span;

test "formats one diagnostic line" {
    const span = Span{
        .file_id = 0,
        .start_line = 4,
        .start_col = 7,
        .end_line = 4,
        .end_col = 12,
    };
    const diagnostic = diagnostics.Diagnostic{
        .level = diagnostics.DiagnosticLevel.err,
        .code = diagnostics.DiagnosticCode.E001,
        .span = span,
        .message = "undeclared name 'mystery'",
        .notes = &.{},
    };

    const line = try diagnostics.formatDiagnosticLine(std.testing.allocator, "tests/fixtures/circuits/unknown_component.circ", diagnostic);
    defer std.testing.allocator.free(line);

    try std.testing.expectEqualStrings(
        "tests/fixtures/circuits/unknown_component.circ:4:7: error: E001: undeclared name 'mystery'",
        line,
    );
}

test "every diagnostic code has default message and formatting" {
    const span = Span{
        .file_id = 0,
        .start_line = 1,
        .start_col = 1,
        .end_line = 1,
        .end_col = 1,
    };

    for (codes.templates) |entry| {
        try std.testing.expect(entry.default_message.len > 0);

        const diagnostic = diagnostics.makeDiagnostic(entry.code, span);
        try std.testing.expectEqualStrings(entry.default_message, diagnostic.message);

        const line = try diagnostics.formatDiagnosticLine(std.testing.allocator, "file.circ", diagnostic);
        defer std.testing.allocator.free(line);

        try std.testing.expect(std.mem.indexOf(u8, line, @tagName(entry.code)) != null);
    }
}

test "nearName: case, prefix, abbreviation and one edit" {
    try std.testing.expect(diagnostics.nearName("A", "a"));
    try std.testing.expect(diagnostics.nearName("input", "in"));
    try std.testing.expect(diagnostics.nearName("o", "out"));
    try std.testing.expect(diagnostics.nearName("address", "addr"));
    try std.testing.expect(diagnostics.nearName("adr", "addr"));
    try std.testing.expect(diagnostics.nearName("dim", "din"));
    try std.testing.expect(diagnostics.nearName("clock", "clk"));
    try std.testing.expect(diagnostics.nearName("write", "we"));
    try std.testing.expect(!diagnostics.nearName("data", "din"));
    try std.testing.expect(!diagnostics.nearName("in0", "a"));
    try std.testing.expect(!diagnostics.nearName("x", "a"));
    try std.testing.expect(!diagnostics.nearName("we", "clk"));
}

test "unknownPortsMessage: positional, near-name, and no guess" {
    const a = std.testing.allocator;
    const and_in: []const []const u8 = &.{ "a", "b" };
    const out: []const []const u8 = &.{"out"};

    const both = try diagnostics.unknownPortsMessage(a, .input, &.{ "in0", "in1" }, "and", and_in, and_in, true, false);
    defer a.free(both);
    try std.testing.expectEqualStrings(
        "'and' has no input ports 'in0', 'in1'; its inputs are 'a', 'b'; did you mean a=, b=?",
        both,
    );

    // `a` is already connected: the one unknown port can only be `b`.
    const one = try diagnostics.unknownPortsMessage(a, .input, &.{"in1"}, "and", and_in, &.{"b"}, true, false);
    defer a.free(one);
    try std.testing.expectEqualStrings("'and' has no input port 'in1'; its inputs are 'a', 'b'; did you mean b=?", one);

    // Both inputs are connected: a third port has nowhere to go.
    const extra = try diagnostics.unknownPortsMessage(a, .input, &.{"c"}, "and", and_in, &.{}, true, false);
    defer a.free(extra);
    try std.testing.expectEqualStrings("'and' has no input port 'c'; its inputs are 'a', 'b'", extra);

    // One unknown port, two free: a guess would be arbitrary, and the
    // instance is an input short whichever one was meant.
    const arbitrary = try diagnostics.unknownPortsMessage(a, .input, &.{"x"}, "and", and_in, and_in, true, true);
    defer a.free(arbitrary);
    try std.testing.expectEqualStrings("'and' has no input port 'x'; its inputs are 'a', 'b', and each must be connected", arbitrary);

    // A near name needs no licence: `clock` is `clk` wherever it is
    // written, and `data` is then `din` because nothing else is left. The
    // answer keeps the order the unknown ports were written in.
    const ram_in: []const []const u8 = &.{ "addr", "din", "we", "clk" };
    const near = try diagnostics.unknownPortsMessage(a, .input, &.{ "clock", "data" }, "ram", ram_in, &.{ "din", "clk" }, false, false);
    defer a.free(near);
    try std.testing.expectEqualStrings(
        "'ram' has no input ports 'clock', 'data'; its inputs are 'addr', 'din', 'we', 'clk'; did you mean clk=, din=?",
        near,
    );

    const single = try diagnostics.unknownPortsMessage(a, .input, &.{"input"}, "not", &.{"in"}, &.{"in"}, false, false);
    defer a.free(single);
    try std.testing.expectEqualStrings("'not' has no input port 'input'; its input is 'in'; did you mean in=?", single);

    const output = try diagnostics.unknownPortsMessage(a, .output, &.{"q"}, "and", out, out, false, false);
    defer a.free(output);
    try std.testing.expectEqualStrings("'and' has no output port 'q'; its output is 'out'; did you mean .out?", output);

    // Two outputs and no near name: no guess.
    const two = try diagnostics.unknownPortsMessage(a, .output, &.{"q"}, "ha", &.{ "sum", "carry" }, &.{ "sum", "carry" }, false, false);
    defer a.free(two);
    try std.testing.expectEqualStrings("'ha' has no output port 'q'; its outputs are 'sum', 'carry'", two);
}

test "unknownPortsMessage: order alone is never a suggestion for asymmetric inputs" {
    const a = std.testing.allocator;
    const mux_in: []const []const u8 = &.{ "sel", "d0", "d1" };

    // `mux m(x=x, y=y, z=s)`: pairing in order would wire data to the
    // select line and compile clean. List the inputs and guess nothing.
    const none = try diagnostics.unknownPortsMessage(a, .input, &.{ "x", "y", "z" }, "mux", mux_in, mux_in, false, false);
    defer a.free(none);
    try std.testing.expectEqualStrings("'mux' has no input ports 'x', 'y', 'z'; its inputs are 'sel', 'd0', 'd1'", none);

    // Names still carry it: a numbered suffix and a near name.
    const named = try diagnostics.unknownPortsMessage(a, .input, &.{ "in0", "in1", "select" }, "mux", mux_in, mux_in, false, false);
    defer a.free(named);
    try std.testing.expectEqualStrings(
        "'mux' has no input ports 'in0', 'in1', 'select'; its inputs are 'sel', 'd0', 'd1'; did you mean d0=, d1=, sel=?",
        named,
    );

    // A partial match is no suggestion: `x` and `y` are still a guess.
    const partial = try diagnostics.unknownPortsMessage(a, .input, &.{ "x", "y", "select" }, "mux", mux_in, mux_in, false, false);
    defer a.free(partial);
    try std.testing.expectEqualStrings("'mux' has no input ports 'x', 'y', 'select'; its inputs are 'sel', 'd0', 'd1'", partial);

    // One port left for one input is not a guess.
    const last = try diagnostics.unknownPortsMessage(a, .input, &.{"z"}, "mux", mux_in, &.{"d1"}, false, false);
    defer a.free(last);
    try std.testing.expectEqualStrings("'mux' has no input port 'z'; its inputs are 'sel', 'd0', 'd1'; did you mean d1=?", last);

    // `mux m(in1=x, in2=y, sel=s)`: a caller numbering from one. `in1`
    // alone would match `d1` and leave `d0` for `in2`, swapping the data
    // inputs. The family matches whole or not at all.
    const from_one = try diagnostics.unknownPortsMessage(a, .input, &.{ "in1", "in2" }, "mux", mux_in, &.{ "d0", "d1" }, false, false);
    defer a.free(from_one);
    try std.testing.expectEqualStrings("'mux' has no input ports 'in1', 'in2'; its inputs are 'sel', 'd0', 'd1'", from_one);

    // The family's failure does not spread: `select` still has its near
    // name, but a suggestion needs every port, so none is made.
    const mixed = try diagnostics.unknownPortsMessage(a, .input, &.{ "in1", "in2", "select" }, "mux", mux_in, mux_in, false, false);
    defer a.free(mixed);
    try std.testing.expectEqualStrings("'mux' has no input ports 'in1', 'in2', 'select'; its inputs are 'sel', 'd0', 'd1'", mixed);

    // A lone numbered port is no family: it matches by its number.
    const lone = try diagnostics.unknownPortsMessage(a, .input, &.{"in1"}, "mux", mux_in, &.{ "d0", "d1" }, false, true);
    defer a.free(lone);
    try std.testing.expectEqualStrings("'mux' has no input port 'in1'; its inputs are 'sel', 'd0', 'd1', and each must be connected; did you mean d1=?", lone);

    // Interchangeable inputs take a family in order, from zero or from one.
    const and_in: []const []const u8 = &.{ "a", "b" };
    const gate = try diagnostics.unknownPortsMessage(a, .input, &.{ "in1", "in2" }, "and", and_in, and_in, true, false);
    defer a.free(gate);
    try std.testing.expectEqualStrings("'and' has no input ports 'in1', 'in2'; its inputs are 'a', 'b'; did you mean a=, b=?", gate);

    // `ram` is a primitive, but its inputs are not interchangeable either.
    const ram_in: []const []const u8 = &.{ "addr", "din", "we", "clk" };
    const ram = try diagnostics.unknownPortsMessage(a, .input, &.{ "p", "q" }, "ram", ram_in, &.{ "din", "we" }, false, false);
    defer a.free(ram);
    try std.testing.expectEqualStrings("'ram' has no input ports 'p', 'q'; its inputs are 'addr', 'din', 'we', 'clk'", ram);
}

test "suggestName: one case-only match, or one name one edit away" {
    try std.testing.expectEqualStrings("CarryIn", diagnostics.suggestName("carryin", &.{ "a", "CarryIn", "sum" }).?);
    try std.testing.expectEqualStrings("total", diagnostics.suggestName("totl", &.{ "total", "b" }).?);
    // Case beats an edit: `Sum` is `sum`, whatever else is near.
    try std.testing.expectEqualStrings("sum", diagnostics.suggestName("Sum", &.{ "sum", "Sun" }).?);
    // Ties, at either strength.
    try std.testing.expect(diagnostics.suggestName("sum", &.{ "sum1", "sum2" }) == null);
    try std.testing.expect(diagnostics.suggestName("sel", &.{ "Sel", "SEL" }) == null);
    // The same name listed twice is one candidate.
    try std.testing.expectEqualStrings("total", diagnostics.suggestName("totl", &.{ "total", "total" }).?);
    // Short names are one edit from everything.
    try std.testing.expect(diagnostics.suggestName("c", &.{ "a", "b" }) == null);
    try std.testing.expect(diagnostics.suggestName("ab", &.{"abc"}) == null);
    // Nothing near.
    try std.testing.expect(diagnostics.suggestName("clock", &.{ "data", "reset" }) == null);
}
