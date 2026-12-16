---
layout: ../../layouts/DocsLayout.astro
title: "WASM Runtime API"
description: "The export and import contract for every compiled .wasm artifact."
---

Each `.wasm` produced by `circ-compile <input>.circ -o <out>.wasm` is a self-contained module: it embeds a prebuilt simulation runtime plus this circuit's topology as a custom section. The host loads the module, copies the topology bytes into linear memory, calls `init()`, and then drives the circuit through the small fixed export surface below.

This document is the contract for the **default compile path** (the artifact shipped to hosts). The optional `--emit-zig` path generates a standalone Zig source with a richer experimental export surface; that surface is unstable, and this document does not describe it.

## Imports (host → WASM)

The host must supply two functions in the `env` namespace at instantiation time:

| Import        | Signature                                  | Purpose                                                          |
|---------------|--------------------------------------------|------------------------------------------------------------------|
| `debugEnabled`| `() => i32`                                | Return `1` to receive log callbacks, `0` to suppress them.       |
| `onDebugLog`  | `(ptr: i32, len: i32, logType: i32) => void` | Receives a UTF-8 log message in linear memory. `logType`: `0` debug, `1` info, `2` warn, `3` error. The runtime owns the buffer; do not call back into the runtime to free it. |

If `debugEnabled` returns `0`, the runtime never calls `onDebugLog`, but **both imports must be present** or instantiation will fail. Provide no-op stubs when you don't care about logs.

## Exports (WASM → host)

```
memory:             WebAssembly.Memory
topology_alloc:     (len: i32) => i32                      // host buffer for topology bytes; returns ptr (or -1 on OOM)
init:               ()        => void                       // construct circuit from the topology buffer
run:                ()        => void                       // drain the event queue until the circuit settles
getSimulationStatus: ()       => i32                        // -1 before init, 0 usable, 1 settle budget exhausted (new artifacts)
setPin:             (id: i32, value: i64, defined: i64) => i32  // 0 driven, negative refused (void in older artifacts)
getOutputValue:     (id: i32) => i64                        // BitVecState.value of the component's output
getOutputDefined:   (id: i32) => i64                        // BitVecState.defined of the component's output
outputBuffer:       ()        => i32                        // pointer to the bulk output buffer, or -1 (new artifacts)
storeOutputs:       ()        => i32                        // fill the buffer with every output; node count or a negative status (new artifacts)

// Memory family — meaningful only for ids of rom/ram components (see "Memory exports")
getMemInfo:         (id: i32) => i32                        // (kind << 16) | (W << 8) | A, or -1
memBuffer:          (id: i32) => i32                        // pointer to the memory's staging buffer, or -1
memLoad:            (id: i32, len: i32) => i32              // replace every cell from staging[0..len]; status
memStore:           (id: i32) => i32                        // export every cell into the staging buffer; bytes written or a negative status
memClear:           (id: i32) => i32                        // every cell becomes undefined; status
setMemWord:         (id: i32, addr: i32, value: i64, defined: i64) => i32   // write one word; status
getMemValue:        (id: i32, addr: i32) => i64             // BitVecState.value of one cell (0 on any error)
getMemDefined:      (id: i32, addr: i32) => i64             // BitVecState.defined of one cell (0 on any error)

// Engine choice — optional; without it the artifact runs the event engine (see "Choosing the engine")
program_alloc:      (len: i32) => i32                       // host buffer for the CHIP program bytes; returns ptr (or -1)
selectEngine:       (kind: i32, strict: i32) => i32         // before init: 0 event, 1 compiled; status
getEngine:          ()        => i32                        // 0 event, 1 compiled
engineFaultCount:   ()        => i32                        // faults the compiled engine has to report
engineFault:        (index: i32) => i64                     // one fault, packed; -1 out of range
```

The i64 fields cross the JS↔WASM boundary as `BigInt`. A component's state is a `BitVecState`-shaped `(value, defined)` pair where each bit of `defined` says whether the corresponding bit of `value` is meaningful:

| `defined` bit | `value` bit | Interpretation |
|---------------|-------------|----------------|
| `1`           | `0`         | low            |
| `1`           | `1`         | high           |
| `0`           | (ignored)   | undefined      |

For a width-`W` component, only the low `W` bits of each i64 are meaningful; bits beyond `W` read as zero, and the runtime silently drops them on write.

### `topology_alloc(len)` and `init()`

The compiled `.wasm` carries the circuit topology as a `circ.topology.v0.min` custom section, **not** in linear memory. The host must copy those bytes into the runtime's linear memory before `init()` runs. The protocol is:

1. Read the section: `WebAssembly.Module.customSections(module, "circ.topology.v0.min")`.
2. Call `topology_alloc(byteLength)`. The runtime allocates a buffer in linear memory and returns its pointer (or `-1` on allocation failure).
3. Copy the section bytes to that pointer in `memory.buffer`.
4. Call `init()`. The runtime parses the buffer, builds the circuit graph, and marks itself initialised.

`init()` is idempotent: calling it after the runtime is initialised is a no-op. With no topology loaded, it initialises an *empty* circuit and latches, so the runtime ignores a later `topology_alloc` + `init()`; only a topology that fails to parse leaves the runtime uninitialised and `init()` retryable. Always copy the section before the first `init`.

### `outputBuffer()` and `storeOutputs()`

A host that draws the whole circuit reads every component after every drive. Through the paired getters that is two calls a component; the SAP-1 showcase has 4,894 components, so one redraw crossed the boundary 9,788 times. The bulk pair does it in one call.

1. Call `outputBuffer()` once. It returns a pointer to a buffer of 16 bytes per component, allocated on the first call and stable afterwards, or `-1` before `init()` or when the allocation fails. The pointer is a multiple of 8.
2. Call `storeOutputs()` whenever the state is wanted. It writes, for component `i`, what `getOutputValue(i)` returns at bytes `16 * i` and what `getOutputDefined(i)` returns at bytes `16 * i + 8`, each as a little-endian u64, and returns the component count. It returns `-1` before `init()` and `-6` when `outputBuffer()` was never called.
3. Read the buffer through a view of `memory.buffer` taken after the call: an allocation inside the runtime may replace the buffer object.

The values are exactly the getters' values, including the all-undefined reads that follow an exhausted settle budget. Both exports are additive; a host must feature-detect them and fall back to the getters on an older artifact.

### `run()`

Drains the engine's event queue until empty or its settling work budget is exhausted. Settling delays are `5` time-units per gate (memories included) and `1` per `wire`/`output_pin`/`led`/`slice`/`concat` (see `lib/circuit.zig`); a sub-circuit's input pin adds none, so a circuit settles the same inline or split into modules. Successful calls settle the cascade without host-driven ticks.

`run()` is a no-op if `init()` has not run successfully.

### Settling failures and `getSimulationStatus()`

New artifacts cap each settle at 1,000,000 work units (event pops, inertial candidate validations, downstream evaluations, and rejected-target recalculations). Gate-feedback circuits still compile, but a non-settling drive cannot keep the host inside WASM forever. This is a work budget, not a hard wall-clock limit; very large finite circuits can also exceed it.

On exhaustion, `run`, `setPin`, `memLoad`, `memClear`, and `setMemWord` trap rather than silently returning success. The pending queue is discarded and the runtime remains failed: valid subsequent mutations and `run` trap until the host creates a fresh instance. `init()` remains idempotent and does not clear this failure. Output/memory value and defined-mask getters return zero; `memStore` refuses with `-1`. These undefined values are failure placeholders, not settled results.

The additive `getSimulationStatus()` export distinguishes this failure from an unrelated WASM trap: `-1` means not initialized, `0` means usable, and `1` means the settle budget was exhausted. Hosts must feature-detect it for older artifacts. The playground maps status `1` to `E_NOSETTLE`, shows the failure, and supports reset. Existing artifacts need regeneration to receive the bound; the compiler/runtime/topology calling signatures otherwise remain unchanged.

### `setPin(component_id, value, defined)`

Drives a top-level input pin to the BitVecState `(value, defined)` and returns a status. `component_id` is the global integer ID of a root input pin: an `input_pin` record of the `circ.topology.v0.full` section with an empty `origin`.

| Status | Meaning |
| --- | --- |
| `0` | driven; this includes a drive to the value the pin already holds |
| `-1` | runtime not initialised, id out of range, or the id is not an input pin |
| `-8` | the pin has a driver: it is a sub-circuit's input pin |

A refused call changes nothing and does not trap. A sub-circuit's input pin names the signal that drives it; the engine folds it into that driver, so the host cannot set it. Read it with the getters like any other component.

Artifacts built before the status existed return nothing (`undefined` in JavaScript), ignore a bad id silently, and accept a drive of a sub-circuit's pin, which holds a value its driver never produced until that driver next changes. A host that drives every input pin at boot must drive root pins only.

For width-1 inputs, the usual encodings are `setPin(id, 0n, 1n)` for low, `setPin(id, 1n, 1n)` for high, and `setPin(id, 0n, 0n)` for undefined. For wider inputs, each bit of `value` and `defined` corresponds to a bit position; bits set beyond the component's declared width are masked silently.

`setPin` settles the circuit before returning (it enqueues the change and drains the event queue itself), so you can read outputs immediately. Calling `run()` afterwards is a harmless no-op; the examples below keep it to make the drive/settle/read rhythm explicit.

### `getOutputValue(component_id)` and `getOutputDefined(component_id)`

Paired exports. Each call returns one of the two `BitVecState` fields of the component's current output. Returns `0n` for both if the runtime is not initialised or the ID is out of range; the host distinguishes "definitely low" from "undefined" by checking `getOutputDefined` first. The argument is the **driver component ID**, not an output-pin index. For an `output out(in=inv.out)` declaration, you pass `inv`'s component ID, not `out`'s pin ID. `--inspect` prints resolver-local ids (`driver=<id>.<port>` under `Outputs (...)`) that equal the artifact's ids only for a single-file circuit without sub-circuits; for a project, read the `circ.topology.v0.full` section, whose records carry each component's name and kind.

#### Why paired exports instead of one out-pointer call

A previous draft considered a single-call shape: `getOutputState(id, out_ptr: i32)` that wrote a 16-byte `BitVecState` into linear memory at `out_ptr`. Two reasons the paired-export shape won:

- **Simpler host code.** Two function calls return BigInts that the host combines directly. No buffer allocation, no pointer arithmetic, no in-band encoding to standardise (endianness, alignment, sentinel for undefined).
- **The 2× call overhead is irrelevant in practice.** Hosts typically read once after settle, not in a hot loop. If a future use case needs batched reads, a sibling export (`getOutputStateBatch(ids_ptr, out_ptr, count)`) can be added without breaking the paired API.

## Choosing the engine

Every artifact carries two engines. The event engine models every gate delay and is what an artifact runs unless the host asks otherwise. The compiled engine gives the settled value of every signal after each step and nothing in between, in about a tenth of the time; [compiled-engine.md](/reference/compiled-engine) describes it and lists where the two differ. These exports are additive: a host must feature-detect them, and an older artifact has neither them nor the section.

To run the compiled engine, before `init()`:

1. Read the section: `WebAssembly.Module.customSections(module, "circ.program.v0")`. It holds the circuit's CHIP program (Circ Hardware Intermediate Program).
2. Call `program_alloc(byteLength)` and copy the bytes to the pointer it returns, as for the topology.
3. Call `selectEngine(1, strict)`. It returns `0`; `-1` after `init()` or for an unknown engine; `-2` when no program was loaded.
4. Call `init()`. The runtime checks the program; a program it refuses leaves `getSimulationStatus()` at `-1`.

The compiled engine reads only the program; a host that runs it need not copy the topology. Every other export keeps its signature, its ids and its status codes under either engine. `run()` has nothing to drain on the compiled engine, which settles inside each `setPin`.

`strict` decides what a fault does. The compiled engine has two: a `ram` whose clock rises in the same step that changes what it stores, when the two cannot be ordered, and a feedback loop that does not settle.

- `strict != 0`: the step traps, as an exhausted settle budget does, and `getSimulationStatus()` returns `1`. Outputs then read as undefined. Re-instantiate to go on.
- `strict == 0`: the engine continues with the affected values undefined (the loop's signals, or the ram cells the write could have reached) and records one fault per place. This behavior is provisional.

`engineFaultCount()` is `1` after a strict fault and the number of places warned about otherwise. `engineFault(i)` packs one fault into an i64: the kind in bits 56 to 63 (`1` a ram race, `2` a loop that did not settle), the loop's gate count in bits 32 to 55 (`0` for a ram), and in bits 0 to 31 the node id of the ram, or of a gate inside the loop. The `circ.topology.v0.full` section names that node.

```js
const program = new Uint8Array(WebAssembly.Module.customSections(module, 'circ.program.v0')[0]);
const at = exports.program_alloc(program.length);
new Uint8Array(exports.memory.buffer).set(program, at);
if (exports.selectEngine(1, 1) !== 0) throw new Error('no compiled engine');
exports.init();
```

## Memory exports (`rom` / `ram`)

A memory declares only its shape in source (`rom code[8, 4](addr = pc.out)`, `ram data[8, 4](addr = …, din = …, we = …, clk = …)`); its contents are runtime state that the host loads and reads back through the eight `mem*`/`getMem*` exports. Ids are the same positional component ids `setPin` uses. A memory's id is the id of its record in the `circ.topology.v0.full` section (kind `8` for `rom`, `9` for `ram`, matched by `name`); `getMemInfo` confirms the id and returns the widths, so a host can validate its mapping once up front.

A memory's `out` is its asynchronous read port: `getOutputValue(mem_id)` / `getOutputDefined(mem_id)` return the word at the currently presented address, exactly like any other component's output. Cells that were never loaded or written read as undefined (`defined = 0`). A `ram` additionally writes `din` into the addressed cell on a *defined low → defined high* transition of `clk` while `we` is high; the clock is an ordinary input pin the host pulses with `setPin` (`setPin(clk, 0n, 1n)` then `setPin(clk, 1n, 1n)`).

### Image format

Contents cross the boundary as a **headerless raw image**: word `i` occupies bytes `[i * bpw, (i + 1) * bpw)` with `bpw = ceil(W / 8)`, little-endian, and every bit at or above `W` must be zero. The image length must be a whole number of words and at most `2^A` words. A shorter image leaves the remaining cells undefined; an empty image clears the memory. Definedness is not representable on disk: `memLoad` marks every loaded word fully defined, and `memStore` writes `value & defined` (undefined bits become `0`).

### Staging protocol

`memBuffer(id)` returns a pointer to a per-memory staging buffer sized for one full image (`bpw << A` bytes). The runtime allocates it once and reuses it for every later call; the allocation may grow linear memory, so **re-take your `Uint8Array` view of `memory.buffer` after each `memBuffer` call**.

- **Load:** `ptr = memBuffer(id)`; copy the image bytes to `ptr`; `rc = memLoad(id, bytes.length)`; treat any `rc !== 0` as a failure (codes below). The whole memory is replaced.
- **Export:** `n = memStore(id)`; the image is `memory.buffer[memBuffer(id) .. +n]`.
- **Single words:** `setMemWord(id, addr, value, defined)` writes one cell (masked to `W`, canonicalised to `value & defined`); `getMemValue`/`getMemDefined(id, addr)` read one cell.
- **Clear:** `memClear(id)` makes every cell undefined.

Every mutator re-presents the memory's `out` before returning: after `memLoad`, `setMemWord`, or `memClear`, `getOutputValue` on the memory — or on anything it drives — already reflects the new contents, with no `run()` needed. A load or write that leaves the currently presented word unchanged does not advance simulated time.

### Status codes

`memLoad`, `memStore`, `memClear`, and `setMemWord` return `0` on success, or:

| Code | Meaning |
|------|---------|
| `-1` | runtime not initialised, id out of range, or the id is not a `rom`/`ram` |
| `-2` | image length is not a whole number of words |
| `-3` | a word has a bit set at or above the data width `W` |
| `-4` | more words than the memory holds (`> 2^A`) |
| `-5` | `len` is negative or exceeds the staging buffer |
| `-6` | `memBuffer` was never called for this memory |
| `-7` | `addr` is negative or `>= 2^A` |

`memStore` returns the number of bytes written (`bpw << A`) on success. `getMemInfo` returns `-1` for anything that is not a memory. `-4` cannot occur through `memLoad`: the staging buffer is exactly one full image, so an oversize `len` is reported as `-5` before the image is parsed. The same image rules still apply to file-backed loading in `--sim`, where an oversize image is reported as an `E_MEMFMT` reason. These codes matter because `init()` swallows its own errors: a mutator's status is the host's one diagnostic.

### Node example

```js
const mem = 1;                                          // id of the kind-8/9 record named "code" in circ.topology.v0.full
const info = w.getMemInfo(mem);
if (info < 0) throw new Error("not a memory");
const W = (info >> 8) & 0xff, A = info & 0xff;          // data width, address width

// Load a raw image (here: word i = i * 0x11).
const image = new Uint8Array(1 << A).map((_, i) => i * 0x11);
const ptr = w.memBuffer(mem);                           // may grow memory: re-view after
new Uint8Array(w.memory.buffer).set(image, ptr);
const rc = w.memLoad(mem, image.length);
if (rc !== 0) throw new Error(`memLoad failed with ${rc}`);

w.setPin(pc_id, 3n, 0xfn);                              // present address 3
console.log(w.getOutputValue(mem), w.getOutputDefined(mem)); // 0x33n 0xffn

w.setMemWord(mem, 3, 0x77n, 0xffn);                     // out follows at once, no run() needed
const n = w.memStore(mem);                              // export: value & defined per word
const dump = new Uint8Array(w.memory.buffer, w.memBuffer(mem), n).slice();
```

## Custom sections

| Section name              | Contents                                                            |
|---------------------------|---------------------------------------------------------------------|
| `circ.topology.v0.min`    | Compact topology consumed by `init()`. Required.                    |
| `circ.program.v0`         | The circuit's CHIP program (Circ Hardware Intermediate Program), consumed by `init()` when the host selects the compiled engine. Optional for a host; absent from older artifacts. |
| `circ.topology.v0.full`   | Verbose topology for external tooling (names, origin chains, per-port labels); decode it with `lib/topology/full_decoder.zig`. The runtime never reads it, and the in-tree modes (`--preview`, `--sim`, `--truth-table`) build the same payload in process rather than reading it back. |

The runtime is built ReleaseFast and stripped unless `-Dwasm-optimize` says otherwise, so a shipped artifact carries no `name` section; only a `-Dwasm-optimize=Debug` build keeps one.

The `.full` section is not required for execution. Hosts that only run circuits can ignore it; tools that need names, hierarchy, or per-port labels should read `.full`.

## Minimal Node integration

```js
import fs from "node:fs";

const bytes = fs.readFileSync(process.argv[2]);
const mod   = await WebAssembly.compile(bytes);

const { exports: w } = await WebAssembly.instantiate(mod, {
  env: {
    debugEnabled: () => 0,
    onDebugLog:   () => {},
  },
});

// 1. Copy the topology section into linear memory.
const [topoSection] = WebAssembly.Module.customSections(mod, "circ.topology.v0.min");
const topoBytes = new Uint8Array(topoSection);
const ptr = w.topology_alloc(topoBytes.length);
new Uint8Array(w.memory.buffer).set(topoBytes, ptr);

// 2. Build the circuit and drive it.
w.init();
w.setPin(0, 1n, 1n);                            // pin id=0 → high (value=1, defined=1)
w.run();
const value   = w.getOutputValue(1);            // BigInt
const defined = w.getOutputDefined(1);          // BigInt
console.log(defined === 0n
  ? "undefined"
  : value === 0n ? "low" : "high");             // "low" (NOT of high)
```

For wider inputs, the helper pattern is:

```js
// Drive a width-4 input bus to the value 0b1010, all four bits defined.
w.setPin(input_id, 0b1010n, 0b1111n);
w.run();
const v = w.getOutputValue(output_id);  // e.g. 0b1010n for a passthrough
const d = w.getOutputDefined(output_id); // 0b1111n
```

To collapse a paired read back into the legacy 3-state encoding when integrating with code that still uses it:

```js
const readScalar = (id) =>
  w.getOutputDefined(id) === 0n
    ? 2                               // undefined
    : w.getOutputValue(id) === 0n ? 0 : 1; // low / high
```

## Things that are *not* exports today

Earlier drafts of this project anticipated additional exports — `deinit`, `reset`, `stop`, `getStateSnapshot`, `getTopology`, `getPendingEvents`, `getFileInfo`, `freeBuffer` — and a separate `onStateChange` import. None of these appear in the artifact that `circ-compile … -o out.wasm` produces today. The extra exports survive only in `lib/emit/runtime.zig`, the experimental `--emit-zig` pipeline; the `onStateChange` import was never wired into any pipeline and exists nowhere in the codebase. Either may appear in a future runtime version. If your host needs change-notifications, poll `getOutputValue` / `getOutputDefined` after each `run()`.
