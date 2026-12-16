// One simulation session, three faces.
//
// The playground used to let the canvas own the runtime: `renderCircuit`
// created the `CircRuntime` inside the canvas, the memory dock reached it
// through `sim.view.runtime`, and nothing else could drive the circuit. This
// is the thing that outlives the canvas: it owns the runtime built from the
// compiled artifact, knows the root pins and memories by name in declaration
// order (the same collection `lib/engine_session.zig` makes for `--sim`:
// `origin.length === 0`, inputs then outputs), drives and reads through the
// renderer's typed runtime, and tells every face after each change. The
// canvas, the Data tab and the console are faces on it; none holds a runtime
// of its own.
//
// Errors are the protocol's, as values: the ten codes of
// `lib/sim/protocol.zig`, with the argument `--sim` would print after them.
// The console spells them `err E_NOPIN a`; the Data tab spells them as a
// sentence. One set of reasons, two spellings.
//
// The runtime is injected: `CircRuntime` on the page, a stub in a test.

import { ComponentKind, widthMask, type BitValue } from 'circ-renderer/topology';
import { NoSettleError, NO_SETTLE_MESSAGE } from './simulation-error.ts';
import { applyImportedImages, type ImportedImages } from '../utils/source-images.ts';
import {
  applyRomImages,
  imageErrorReason,
  romPlan,
  validateImageBytes,
  type ApplyResult,
  type MemorySymbol,
  type RomImageMap,
} from '../utils/rom-image.ts';

export type PinKind = 'in' | 'out';
export interface PinRef {
  name: string;
  id: number;
  width: number;
  kind: PinKind;
}
export interface MemRef {
  name: string;
  id: number;
  kind: 'rom' | 'ram';
  width: number;
  addrWidth: number;
}

/** The ten codes of `lib/sim/protocol.zig`, as the session reports them. */
export type SimError =
  | 'E_PROTO'
  | 'E_NOPIN'
  | 'E_NOTIN'
  | 'E_WIDTH'
  | 'E_BADVAL'
  | 'E_NOSETTLE'
  | 'E_NOMEM'
  | 'E_IO'
  | 'E_MEMFMT'
  | 'E_ADDR';

export type SimFailure = { ok: false; code: SimError; arg: string };
export type SimResult<T = object> = ({ ok: true } & T) | SimFailure;

/** The slice of the decoded topology the session reads. */
export interface TopologyLike {
  components: readonly {
    id: number;
    kind: number;
    name: string;
    width: number;
    origin: readonly unknown[];
    memory?: { addrWidth: number };
  }[];
}

/**
 * The slice of `CircRuntime` the session uses. A test stubs it; the page
 * hands in the real one. Every value is `(value, defined, width)` with bigint
 * masks, as the renderer's `BitValue` is.
 */
export interface RuntimeLike {
  readonly topology: TopologyLike;
  setValue(id: number, value: bigint, defined: bigint): void;
  run(): void;
  readValue(id: number): BitValue;
  readonly hasMemory: boolean;
  memories(): readonly { id: number; name: string; info: { kind: 'rom' | 'ram'; width: number; addrWidth: number } }[];
  readMemWord(id: number, addr: number): BitValue;
  writeMemWord(id: number, addr: number, value: bigint, defined: bigint): number;
  loadMemImage(id: number, bytes: Uint8Array): number;
  storeMemImage(id: number): Uint8Array | null;
  clearMem(id: number): number;
  destroy(): void;
  /** Absent on a stub and on an older loader: the event engine. */
  readonly engine?: 'event' | 'compiled';
  engineFaults?(): { kind: 'race' | 'nosettle'; node: number; loopSize: number }[];
  engineFaultCount?(): number;
}

/** Something the compiled engine could not compute, with the sentence `--sim` prints for it. */
export interface SessionFault {
  kind: 'race' | 'nosettle';
  /** The instance path of the ram, or of a gate inside the loop. */
  place: string;
  message: string;
}

/** A component's instance path: the aliases that lead to it, then its name. */
export function placeOf(topology: TopologyLike, id: number): string {
  const comp = topology.components.find((c) => c.id === id);
  if (!comp) return `#${id}`;
  const frames = comp.origin as readonly { alias?: string }[];
  return frames.map((frame) => `${frame.alias ?? ''}.`).join('') + (comp.name !== '' ? comp.name : `#${id}`);
}

/** The sentence `lib/compiled_session.zig` writes for the same fault. */
export function faultMessage(fault: { kind: 'race' | 'nosettle'; loopSize: number }, place: string): string {
  if (fault.kind === 'race') {
    return `ram '${place}': its clock rose in the same step that changed what it stores, and the compiled engine cannot tell which came first; use the event engine`;
  }
  if (fault.loopSize === 0) return `ram '${place}': its writes keep raising a clock and never settle; use the event engine`;
  return `a loop of ${fault.loopSize} gates at '${place}' did not settle; use the event engine`;
}

export interface SessionWarning {
  code: string;
  file: string;
  line: number;
  col: number;
  message: string;
}

export interface SessionInit {
  bytes: Uint8Array;
  /** `CircRuntime.loadFromBytes` on the page; a stub factory in a test. */
  load: (bytes: Uint8Array) => Promise<RuntimeLike>;
  /** Declared roms and their images from the Memory tab, applied at build and at reset. */
  roms?: readonly MemorySymbol[];
  images?: RomImageMap;
  importedImages?: ImportedImages;
  /** Analysis warnings, for the console's handshake. */
  warnings?: readonly SessionWarning[];
  /**
   * Drive every root input low and settle once after building, the way the
   * page has always booted a canvas (the renderer's `loadFromBytes` did it
   * until the session took over loading with `noInitialPinDrive`). Never
   * applied by `reset`, which is the protocol's: every pin floating, as after
   * `init()`. A test that replays `--sim` transcripts leaves this off.
   */
  bootLow?: boolean;
}

/** One pin as it was driven: the value and the mask the runtime received. */
export interface DriveAssign {
  name: string;
  value: bigint;
  defined: bigint;
}

export type SessionEvent =
  /** Pins were driven, by any face; `names` is `assigns` by name, for a face that only refreshes.
   *  `origin: 'clock'` marks a run of clock edges reported as one event: `assigns` holds the
   *  level the pin was left at and `edges` how many were driven to get there. */
  | { kind: 'drive'; names: readonly string[]; assigns: readonly DriveAssign[]; origin?: 'clock'; edges?: number }
  /** One cell written. */
  | { kind: 'memory'; name: string; op: 'poke'; addr: bigint; value: bigint; defined: bigint }
  /** Every cell unknown. */
  | { kind: 'memory'; name: string; op: 'clear' }
  /** An image of `words` words replaced every cell. */
  | { kind: 'memory'; name: string; op: 'load'; words: number }
  /** `reset`: a new runtime; a face holding the old one rebuilds. */
  | { kind: 'rebuilt' }
  | { kind: 'destroyed' };

export type SessionListener = (event: SessionEvent) => void;

/** Lifecycle bookkeeping is separate from the stable face/console event stream. */
export type SessionLifecycleEvent =
  | { kind: 'settle-failed'; message: string }
  | { kind: 'reset-started' }
  | { kind: 'reset-finished'; preloads: ApplyResult }
  | { kind: 'reset-failed'; message: string }
  | { kind: 'run-finished' };

export type SessionLifecycleListener = (event: SessionLifecycleEvent) => void;

export interface Assign {
  pin: string;
  value: bigint;
  /** Omitted: fully defined. */
  defined?: bigint;
}

const fail = (code: SimError, arg: string): SimFailure => ({ ok: false, code, arg });

/** The root pins: `origin` empty, inputs then outputs, in declaration order. */
export function collectPins(topology: TopologyLike): PinRef[] {
  const inputs: PinRef[] = [];
  const outputs: PinRef[] = [];
  for (const c of topology.components) {
    if (c.origin.length !== 0) continue;
    if (c.kind === ComponentKind.InputPin) inputs.push({ name: c.name, id: c.id, width: c.width, kind: 'in' });
    else if (c.kind === ComponentKind.OutputPin) outputs.push({ name: c.name, id: c.id, width: c.width, kind: 'out' });
  }
  return [...inputs, ...outputs];
}

/** The root memories, in declaration order. */
export function collectMems(topology: TopologyLike): MemRef[] {
  const out: MemRef[] = [];
  for (const c of topology.components) {
    if (c.origin.length !== 0) continue;
    if (c.kind !== ComponentKind.Rom && c.kind !== ComponentKind.Ram) continue;
    out.push({
      name: c.name,
      id: c.id,
      kind: c.kind === ComponentKind.Rom ? 'rom' : 'ram',
      width: c.width,
      addrWidth: c.memory?.addrWidth ?? 0,
    });
  }
  return out;
}

/** True when `value` and `defined` both fit in `width` bits. */
const fits = (width: number, value: bigint, defined: bigint): boolean =>
  value >= 0n && defined >= 0n && value >> BigInt(width) === 0n && defined >> BigInt(width) === 0n;

export class SimSession {
  private rt: RuntimeLike;
  private readonly bytes: Uint8Array;
  private readonly load: SessionInit['load'];
  private readonly roms: readonly MemorySymbol[];
  private readonly images: RomImageMap;
  private readonly importedImages?: ImportedImages;
  private readonly listeners = new Set<SessionListener>();
  private readonly lifecycleListeners = new Set<SessionLifecycleListener>();
  private alive = true;
  private generation = 0;
  private resetting: Promise<void> | null = null;
  private preloads: ApplyResult = { applied: [], errors: new Map() };
  private didNotSettle = false;
  get failedToSettle(): boolean { return this.didNotSettle; }

  readonly pins: readonly PinRef[];
  readonly mems: readonly MemRef[];
  readonly warnings: readonly SessionWarning[];

  private constructor(init: SessionInit, runtime: RuntimeLike) {
    this.rt = runtime;
    this.bytes = init.bytes;
    this.load = init.load;
    this.roms = init.roms ?? [];
    this.images = init.images ?? new Map();
    this.importedImages = init.importedImages;
    this.warnings = init.warnings ?? [];
    this.pins = collectPins(runtime.topology);
    this.mems = collectMems(runtime.topology);
    this.observeRuntimeFailure(runtime);
  }

  private observeRuntimeFailure(runtime: RuntimeLike): void {
    for (const method of ['setValue', 'run', 'writeMemWord', 'clearMem', 'loadMemImage'] as const) {
      const original = runtime[method];
      Object.defineProperty(runtime, method, { configurable: true, value: (...args: unknown[]) => {
        try {
          return Reflect.apply(original, runtime, args);
        } catch (error) {
          if (error instanceof NoSettleError && this.rt === runtime && this.alive && !this.didNotSettle) {
            this.didNotSettle = true;
            this.emitLifecycle({ kind: 'settle-failed', message: error.message });
          }
          throw error;
        }
      } });
    }
  }

  /** Build over a fresh runtime and apply the preloads, as `--sim` does before its handshake. */
  static async build(init: SessionInit): Promise<SimSession> {
    const runtime = await init.load(init.bytes);
    const session = new SimSession(init, runtime);
    try {
      session.applyPreloads({ silent: true, rams: true });
      if (init.bootLow) session.bootLow();
      return session;
    } catch (error) {
      session.destroy();
      throw error;
    }
  }

  /** Every root input to 0, fully defined, then one settle. No event: nothing was watching yet. */
  private bootLow(): void {
    for (const pin of this.pins) {
      if (pin.kind === 'in') this.rt.setValue(pin.id, 0n, widthMask(pin.width));
    }
    this.rt.run();
  }

  /** The current runtime. Replaced by `reset()`; a face that holds it listens for `rebuilt`. */
  get runtime(): RuntimeLike {
    return this.rt;
  }

  /** The engine the session runs on. */
  get engine(): 'event' | 'compiled' {
    return this.rt.engine ?? 'event';
  }

  /** How many places the compiled engine has warned about; one call, for a once-a-frame poll. */
  get faultCount(): number {
    return this.alive ? this.rt.engineFaultCount?.() ?? 0 : 0;
  }

  /**
   * Every place the compiled engine has warned about, in the order met. The
   * page runs that engine not strict, so a fault never stops the session;
   * `reset()` builds a new runtime and so clears the list. Always empty on
   * the event engine.
   */
  faults(): SessionFault[] {
    if (!this.alive) return [];
    return (this.rt.engineFaults?.() ?? []).map((fault) => {
      const place = placeOf(this.rt.topology, fault.node);
      return { kind: fault.kind, place, message: faultMessage(fault, place) };
    });
  }

  get hasRam(): boolean {
    return this.rt.topology.components.some((c) => c.kind === ComponentKind.Ram);
  }

  // ---- listeners ------------------------------------------------------------

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeLifecycle(listener: SessionLifecycleListener): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  private emit(event: SessionEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (err) {
        // One face's throw must not silence the others.
        console.error('sim-session: listener failed', err);
      }
    }
  }

  private emitLifecycle(event: SessionLifecycleEvent): void {
    for (const listener of Array.from(this.lifecycleListeners)) {
      try {
        listener(event);
      } catch (err) {
        console.error('sim-session: lifecycle listener failed', err);
      }
    }
  }

  /** A face drove the runtime around the session (the canvas's click): tell the others what it drove. */
  notifyExternal(assigns: readonly DriveAssign[]): void {
    this.emitDrive(assigns);
  }

  private emitDrive(assigns: readonly DriveAssign[]): void {
    this.emit({ kind: 'drive', names: assigns.map((a) => a.name), assigns });
  }

  // ---- pins -----------------------------------------------------------------

  private input(name: string): PinRef | undefined {
    return this.pins.find((p) => p.kind === 'in' && p.name === name);
  }
  private output(name: string): PinRef | undefined {
    return this.pins.find((p) => p.kind === 'out' && p.name === name);
  }

  /**
   * Resolve a `set`/`eval` target and check its value, as `resolveDrive` does
   * in `lib/sim/loop.zig`: an output is `E_NOTIN`, an unknown name `E_NOPIN`,
   * a bit beyond the width `E_WIDTH`. Nothing is driven here.
   */
  private resolveDrive(a: Assign): SimResult<{ pin: PinRef; defined: bigint }> {
    const pin = this.input(a.pin);
    if (!pin) return fail(this.output(a.pin) ? 'E_NOTIN' : 'E_NOPIN', a.pin);
    const defined = a.defined ?? widthMask(pin.width);
    if (!fits(pin.width, a.value, defined)) return fail('E_WIDTH', a.pin);
    return { ok: true, pin, defined };
  }

  private drive(pin: PinRef, value: bigint, defined: bigint): void {
    this.rt.setValue(pin.id, value, defined);
    this.rt.run();
  }

  /** Drive a root input and settle. An omitted `defined` is the full mask. */
  set(name: string, value: bigint, defined?: bigint): SimResult {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const r = this.resolveDrive({ pin: name, value, defined });
    if (!r.ok) return r;
    try { this.drive(r.pin, value, r.defined); }
    catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    this.emitDrive([{ name, value, defined: r.defined }]);
    return { ok: true };
  }

  /**
   * Drive a one-bit input through `levels` in order, settling after each, and
   * report the run as ONE drive event marked as the clock's. A free-running
   * clock makes hundreds of edges a second; a face that redraws or logs per
   * event must hear of them once per frame, not once per edge. `stop` is asked
   * before every edge, so the caller can bound a frame by time. Returns how
   * many edges were driven.
   */
  clock(name: string, levels: readonly (0 | 1)[], stop?: () => boolean): SimResult<{ edges: number }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const r = this.resolveDrive({ pin: name, value: 0n, defined: 1n });
    if (!r.ok) return r;
    if (r.pin.width !== 1) return fail('E_WIDTH', name);
    let edges = 0;
    let failure: SimFailure | null = null;
    try {
      for (const level of levels) {
        if (edges > 0 && stop?.()) break;
        this.drive(r.pin, BigInt(level), 1n);
        edges += 1;
      }
    } catch (error) {
      if (!(error instanceof NoSettleError)) throw error;
      failure = fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    }
    if (edges > 0) {
      const assign = { name, value: BigInt(levels[edges - 1]), defined: 1n };
      this.emit({ kind: 'drive', names: [name], assigns: [assign], origin: 'clock', edges });
    }
    return failure ?? { ok: true, edges };
  }

  /** Read a root pin: outputs first, then inputs, as `doGet` looks them up. */
  get(name: string): SimResult<{ pin: PinRef; value: BitValue }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const pin = this.output(name) ?? this.input(name);
    if (!pin) return fail('E_NOPIN', name);
    return { ok: true, pin, value: this.rt.readValue(pin.id) };
  }

  /** Every root pin of the kind asked for, inputs then outputs. */
  dump(which: 'in' | 'out' | 'all'): { pin: PinRef; value: BitValue }[] {
    return this.pins
      .filter((p) => which === 'all' || p.kind === which)
      .map((pin) => ({ pin, value: this.rt.readValue(pin.id) }));
  }

  /**
   * One-shot vector: every assignment and query is checked before anything is
   * driven, so a malformed eval is inert; then the assignments are driven in
   * order, each settling, and the queries read.
   */
  eval(assigns: readonly Assign[], queries: readonly string[]): SimResult<{ values: { pin: PinRef; value: BitValue }[] }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const resolved: { pin: PinRef; value: bigint; defined: bigint }[] = [];
    for (const a of assigns) {
      const r = this.resolveDrive(a);
      if (!r.ok) return r;
      resolved.push({ pin: r.pin, value: a.value, defined: r.defined });
    }
    for (const q of queries) {
      if (!this.output(q) && !this.input(q)) return fail('E_NOPIN', q);
    }
    try { for (const r of resolved) this.drive(r.pin, r.value, r.defined); }
    catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    if (resolved.length > 0) this.emitDrive(resolved.map((r) => ({ name: r.pin.name, value: r.value, defined: r.defined })));
    const values = queries.map((q) => {
      const pin = (this.output(q) ?? this.input(q))!;
      return { pin, value: this.rt.readValue(pin.id) };
    });
    return { ok: true, values };
  }

  /** Drain the event queue. Redundant after `set`; kept for parity with the artifact's `run()`. */
  run(): SimResult {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    try { this.rt.run(); }
    catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    this.emitLifecycle({ kind: 'run-finished' });
    return { ok: true };
  }

  // ---- preloads and reset ---------------------------------------------------

  /**
   * Write the Memory tab's images into the runtime, as `--mem` preloads.
   * A face's call says what it wrote (a `load` or a `clear` per image); the
   * build and `reset` apply silently, because the handshake is the record
   * of those moments.
   *
   * `rams` is for those two moments alone. It also writes each ram's kept
   * image, so a ram that has one starts from it and a reset restores it. A
   * ram with no kept image is never written here and so comes up empty. A
   * face's call after an edit leaves every ram as the circuit has it.
   */
  applyPreloads(opts: { silent?: boolean; rams?: boolean } = {}): ApplyResult {
    if (!this.rt.hasMemory) return { applied: [], errors: new Map() };
    const plan = romPlan(this.images, this.roms, { rams: opts.rams });
    const result = applyRomImages(this.rt, plan, this.roms);
    if (this.importedImages) {
      const imported = applyImportedImages(this.rt, this.importedImages, { rams: opts.rams });
      result.applied.push(...imported.applied);
      for (const [name, error] of imported.errors) result.errors.set(name, error);
    }
    if (!opts.silent) {
      for (const name of result.applied) {
        const write = plan.writes.find((w) => w.name === name);
        const mem = this.mem(name);
        if (!write || !mem) continue;
        if (write.bytes === null) this.emit({ kind: 'memory', name, op: 'clear' });
        else this.emit({ kind: 'memory', name, op: 'load', words: write.bytes.length / ((mem.width + 7) >> 3) });
      }
    }
    this.preloads = { applied: [...result.applied], errors: new Map(result.errors) };
    return { applied: [...result.applied], errors: new Map(result.errors) };
  }

  /** The result of the most recent build/reset/manual preload application. */
  get preloadResult(): ApplyResult {
    return { applied: [...this.preloads.applied], errors: new Map(this.preloads.errors) };
  }

  /**
   * The protocol's `reset`: a new runtime from the same bytes, every pin
   * undefined, the preloads re-applied, mid-session memory contents dropped.
   * The old runtime is destroyed; a face holding it rebuilds on `rebuilt`.
   */
  reset(): Promise<void> {
    if (this.resetting) return this.resetting;
    if (!this.alive) return Promise.reject(new Error('Session was destroyed.'));
    const generation = this.generation;
    this.emitLifecycle({ kind: 'reset-started' });
    this.resetting = (async () => {
      try {
        const fresh = await this.load(this.bytes);
        if (!this.alive || generation !== this.generation) {
          fresh.destroy();
          throw new Error('Session was destroyed during reset.');
        }
        const old = this.rt;
        this.rt = fresh;
        this.didNotSettle = false;
        this.observeRuntimeFailure(fresh);
        old.destroy();
        const preloads = this.applyPreloads({ silent: true, rams: true });
        this.emit({ kind: 'rebuilt' });
        this.emitLifecycle({ kind: 'reset-finished', preloads });
      } catch (error) {
        if (this.alive && generation === this.generation) {
          this.emitLifecycle({ kind: 'reset-failed', message: error instanceof Error ? error.message : String(error) });
        }
        throw error;
      }
    })().finally(() => {
      this.resetting = null;
    });
    return this.resetting;
  }

  // ---- memories -------------------------------------------------------------

  private mem(name: string): MemRef | undefined {
    return this.mems.find((m) => m.name === name);
  }

  private wordCount(mem: MemRef): bigint {
    return 1n << BigInt(mem.addrWidth);
  }

  /** Read one cell. */
  peek(name: string, addr: bigint): SimResult<{ mem: MemRef; value: BitValue }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    if (addr < 0n || addr >= this.wordCount(mem)) return fail('E_ADDR', `${name} 0x${addr.toString(16)}`);
    return { ok: true, mem, value: this.rt.readMemWord(mem.id, Number(addr)) };
  }

  /** Write one cell and settle, like `set`. An omitted `defined` is the full mask. */
  poke(name: string, addr: bigint, value: bigint, defined?: bigint): SimResult {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    if (addr < 0n || addr >= this.wordCount(mem)) return fail('E_ADDR', `${name} 0x${addr.toString(16)}`);
    const mask = defined ?? widthMask(mem.width);
    if (!fits(mem.width, value, mask)) return fail('E_WIDTH', name);
    try {
      const rc = this.rt.writeMemWord(mem.id, Number(addr), value, mask);
      if (rc !== 0) return fail('E_PROTO', 'write failed');
      this.rt.run();
    } catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    this.emit({ kind: 'memory', name, op: 'poke', addr, value, defined: mask });
    return { ok: true };
  }

  /** A range of cells; `start` past the end is `E_ADDR`, `count` is clipped. */
  dumpMem(name: string, start?: bigint, count?: bigint): SimResult<{ mem: MemRef; cells: { addr: bigint; value: BitValue }[] }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    const total = this.wordCount(mem);
    const from = start ?? 0n;
    if (from < 0n || from >= total) return fail('E_ADDR', `${name} 0x${from.toString(16)}`);
    const n = count === undefined ? total - from : count < total - from ? count : total - from;
    const cells: { addr: bigint; value: BitValue }[] = [];
    for (let addr = from; addr < from + n; addr += 1n) {
      cells.push({ addr, value: this.rt.readMemWord(mem.id, Number(addr)) });
    }
    return { ok: true, mem, cells };
  }

  /** Every cell undefined, and settle. */
  clear(name: string): SimResult {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    try {
      const rc = this.rt.clearMem(mem.id);
      if (rc !== 0) return fail('E_PROTO', 'clear failed');
      this.rt.run();
    } catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    this.emit({ kind: 'memory', name, op: 'clear' });
    return { ok: true };
  }

  /**
   * Replace every cell from a raw image, checked first the way the compiler
   * checks it: an `E_MEMFMT` carries the reason `--sim` prints after the
   * path. A runtime refusal after that check should not happen and is
   * reported with its status.
   */
  loadImage(name: string, bytes: Uint8Array): SimResult<{ mem: MemRef; words: number }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    const checked = validateImageBytes(bytes, mem);
    if (!checked.ok) return fail('E_MEMFMT', imageErrorReason(checked.error, mem));
    try {
      const rc = this.rt.loadMemImage(mem.id, bytes);
      if (rc !== 0) return fail('E_MEMFMT', `runtime refused the image (status ${rc})`);
      this.rt.run();
    } catch (error) { if (error instanceof NoSettleError) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE); throw error; }
    this.emit({ kind: 'memory', name, op: 'load', words: checked.words });
    return { ok: true, mem, words: checked.words };
  }

  /** The whole memory as a raw image, `value & defined` per word. */
  storeImage(name: string): SimResult<{ mem: MemRef; bytes: Uint8Array; words: number }> {
    if (this.didNotSettle) return fail('E_NOSETTLE', NO_SETTLE_MESSAGE);
    const mem = this.mem(name);
    if (!mem) return fail('E_NOMEM', name);
    const bytes = this.rt.storeMemImage(mem.id);
    if (!bytes) return fail('E_PROTO', 'store failed');
    return { ok: true, mem, bytes, words: Number(this.wordCount(mem)) };
  }

  // ---- life -----------------------------------------------------------------

  get isAlive(): boolean {
    return this.alive;
  }

  destroy(): void {
    if (!this.alive) return;
    this.alive = false;
    this.generation += 1;
    this.rt.destroy();
    this.emit({ kind: 'destroyed' });
    this.listeners.clear();
    this.lifecycleListeners.clear();
  }
}
