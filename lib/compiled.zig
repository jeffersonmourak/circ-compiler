//! The compiled engine: a second way to simulate a circuit, beside the event
//! engine in `circuit.zig`. It gives the settled value of every signal after
//! each host step and nothing in between. See DOCS/compiled-engine.md.
pub const program = @import("compiled/program.zig");
pub const compile = @import("compiled/compile.zig");
pub const machine = @import("compiled/machine.zig");

pub const Program = program.Program;
pub const Machine = machine.Machine;
pub const Fault = machine.Fault;
pub const FaultKind = machine.FaultKind;
pub const Value = machine.Value;

test {
    _ = program;
    _ = compile;
    _ = machine;
}
