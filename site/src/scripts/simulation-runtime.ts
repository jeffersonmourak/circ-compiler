import { decodeFullTopology } from 'circ-renderer/topology';
import type { CircRuntime } from 'circ-renderer';
import { NoSettleError } from './simulation-error.ts';

/**
 * The engine a runtime runs on. `event` models every gate delay and is the
 * default. `compiled` gives the settled value of every signal after each
 * step and nothing in between (DOCS/compiled-engine.md).
 */
export type SimEngine = 'event' | 'compiled';

/** One thing the compiled engine could not compute, as the runtime packs it. */
export interface EngineFault {
  kind: 'race' | 'nosettle';
  /** The ram, or a gate inside the loop. */
  node: number;
  /** Gates in the loop; 0 for a ram. */
  loopSize: number;
}

export interface RuntimeOptions {
  engine?: SimEngine;
}

/** Unpack `engineFault(i)`: kind in bits 56..63, loop size in 32..55, node id in 0..31. */
export function decodeEngineFault(packed: bigint): EngineFault | null {
  if (packed < 0n) return null;
  const kind = Number((packed >> 56n) & 0xffn);
  if (kind !== 1 && kind !== 2) return null;
  return {
    kind: kind === 1 ? 'race' : 'nosettle',
    node: Number(packed & 0xffffffffn),
    loopSize: Number((packed >> 32n) & 0xffffffn),
  };
}

/** Use the renderer's public constructor, retaining the additive WASM status
 * query so a settle-budget trap is distinguishable from an unrelated trap.
 * Loads floating; SimSession owns preloads, boot-low, and reset policy. */
export async function loadSimulationRuntime(
  Runtime: typeof CircRuntime,
  bytes: Uint8Array,
  options: RuntimeOptions = {},
): Promise<CircRuntime> {
  const engine = options.engine ?? 'event';
  const module = await WebAssembly.compile(bytes as BufferSource);
  const instance = await WebAssembly.instantiate(module, {
    env: { debugEnabled: () => 0, onDebugLog: () => {}, onStateChange: () => {} },
  });
  const w = instance.exports as unknown as {
    memory: WebAssembly.Memory; topology_alloc(size: number): number; init(): void;
    getSimulationStatus?: () => number;
    program_alloc?: (size: number) => number; selectEngine?: (kind: number, strict: number) => number;
    engineFaultCount?: () => number; engineFault?: (index: number) => bigint;
  };
  const min = WebAssembly.Module.customSections(module, 'circ.topology.v0.min')[0];
  const full = WebAssembly.Module.customSections(module, 'circ.topology.v0.full')[0];
  if (!min || !full) throw new Error('Runtime topology sections are missing.');
  if (engine === 'compiled') {
    // The compiled engine reads only its program. The page runs it not
    // strict: a fault is a warning the page shows, never a trap.
    const program = WebAssembly.Module.customSections(module, 'circ.program.v0')[0];
    if (!program || !w.program_alloc || !w.selectEngine) throw new Error('This artifact has no compiled engine.');
    const at = w.program_alloc(program.byteLength);
    if (at <= 0) throw new Error('Runtime program allocation failed.');
    new Uint8Array(w.memory.buffer, at, program.byteLength).set(new Uint8Array(program));
    if (w.selectEngine(1, 0) !== 0) throw new Error('The runtime refused the compiled engine.');
  } else {
    const ptr = w.topology_alloc(min.byteLength);
    if (ptr <= 0) throw new Error('Runtime topology allocation failed.');
    new Uint8Array(w.memory.buffer, ptr, min.byteLength).set(new Uint8Array(min));
  }
  w.init();
  if (w.getSimulationStatus?.() === -1) throw new Error('Runtime initialization failed.');
  const runtime = new Runtime(instance, bytes, decodeFullTopology(new Uint8Array(full)));
  Object.defineProperty(runtime, 'engine', { value: engine });
  Object.defineProperty(runtime, 'engineFaults', { value: (): EngineFault[] => {
    const count = engine === 'compiled' ? w.engineFaultCount?.() ?? 0 : 0;
    const out: EngineFault[] = [];
    for (let i = 0; i < count; i++) {
      const fault = decodeEngineFault(w.engineFault!(i));
      if (fault) out.push(fault);
    }
    return out;
  } });
  // One call across the boundary for the page's once-a-frame poll.
  Object.defineProperty(runtime, 'engineFaultCount', { value: (): number =>
    engine === 'compiled' ? w.engineFaultCount?.() ?? 0 : 0 });
  // Canvas drives use this same runtime instance, so they also get typed errors.
  for (const method of ['setValue', 'run', 'writeMemWord', 'clearMem', 'loadMemImage'] as const) {
    const original = runtime[method];
    Object.defineProperty(runtime, method, { configurable: true, value: (...args: unknown[]) => {
      if (w.getSimulationStatus?.() === 1) throw new NoSettleError();
      try {
        return Reflect.apply(original, runtime, args);
      } catch (error) {
        if (w.getSimulationStatus?.() === 1) throw new NoSettleError();
        throw error;
      }
    } });
  }
  return runtime;
}
