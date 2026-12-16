pub const DiagnosticCode = enum {
    E001,
    E002,
    E003,
    E004,
    E005,
    E006,
    E007,
    E008,
    E009,
    E010,
    E011,
    E012,
    E013,
    E014,
    E015,
    E016,
    E017,
    E018,
    W001,
    W002,
    W003,
};

pub const CodeTemplate = struct {
    code: DiagnosticCode,
    default_message: []const u8,
};

pub const templates = [_]CodeTemplate{
    .{ .code = .E001, .default_message = "undeclared name" },
    .{ .code = .E002, .default_message = "unknown port" },
    .{ .code = .E003, .default_message = "multiple drivers for input port" },
    .{ .code = .E004, .default_message = "required input is unconnected" },
    .{ .code = .E005, .default_message = "duplicate instance name" },
    .{ .code = .E006, .default_message = "name shadows built-in" },
    // Retired: nothing emits E007. An output lost its driver only when the
    // driver was an undeclared name, which is E001. The number is reserved.
    .{ .code = .E007, .default_message = "output has no assigned driver" },
    .{ .code = .E008, .default_message = "combinational loop detected" },
    .{ .code = .E009, .default_message = "import not found" },
    .{ .code = .E010, .default_message = "import cycle detected" },
    .{ .code = .E011, .default_message = "import alias collision" },
    .{ .code = .E012, .default_message = "unknown sub-circuit port" },
    .{ .code = .E013, .default_message = "sub-circuit arity mismatch" },
    .{ .code = .E014, .default_message = "width mismatch" },
    .{ .code = .E015, .default_message = "sub-circuit is not parametric" },
    .{ .code = .E016, .default_message = "parameter count mismatch" },
    .{ .code = .E017, .default_message = "memory parameter list malformed" },
    .{ .code = .E018, .default_message = "memory width out of range" },
    .{ .code = .W001, .default_message = "unused input declaration" },
    .{ .code = .W002, .default_message = "dangling output declaration" },
    .{ .code = .W003, .default_message = "unused import declaration" },
};

pub fn defaultMessage(code: DiagnosticCode) []const u8 {
    inline for (templates) |entry| {
        if (entry.code == code) return entry.default_message;
    }
    unreachable;
}
