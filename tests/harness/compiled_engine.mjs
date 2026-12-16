// Drives one compiled artifact on both of its engines, for
// tests/e2e/compiled_engine_wasm_test.zig and for timing by hand.
//
//   node compiled_engine.mjs check <wasm> <script.sim> <cycles>
//       Run the script's `set` lines and then <cycles> clock cycles on the
//       event engine and the compiled engine, and compare every node after
//       every step.
//   node compiled_engine.mjs fault <wasm> <pin>
//       Drive <pin> low then high on a circuit that oscillates when it is
//       high, strict and not strict.
//   node compiled_engine.mjs bench <wasm> <script.sim> <cycles>
//       Time a clock cycle on each engine.
import { readFileSync } from 'node:fs';

const [, , mode, wasmPath, arg, cyclesArg] = process.argv;
const bytes = readFileSync(wasmPath);
const mod = await WebAssembly.compile(bytes);
const section = (name) => new Uint8Array(WebAssembly.Module.customSections(mod, name)[0]);
const env = new Proxy({}, { get: (_, key) => (key === 'debugEnabled' ? () => 0 : () => {}) });

/** Root pins by name, from the full topology section. */
function rootPins() {
  const full = section('circ.topology.v0.full');
  const view = new DataView(full.buffer, full.byteOffset, full.byteLength);
  const text = new TextDecoder();
  let at = 5;
  const u32 = () => { const v = view.getUint32(at, true); at += 4; return v; };
  const str = () => { const n = u32(); const s = text.decode(full.subarray(at, at + n)); at += n; return s; };
  const pins = new Map();
  const count = u32();
  for (let i = 0; i < count; i++) {
    const id = u32();
    const kind = full[at++];
    at++; // width
    const name = str();
    const frames = u32();
    for (let f = 0; f < frames; f++) { str(); str(); u32(); }
    if (kind === 6) at += 2;
    if (kind === 8 || kind === 9) at += 1;
    if (frames === 0 && (kind === 0 || kind === 5)) pins.set(name, id);
  }
  return pins;
}

/** A fresh instance on one engine. `engine` is 'event' or 'compiled'. */
async function open(engine, strict = true) {
  const { exports: x } = await WebAssembly.instantiate(mod, { env });
  // The allocation can grow the memory, so the view is taken after it.
  const copy = (alloc, data) => { const at = alloc(data.length); new Uint8Array(x.memory.buffer).set(data, at); };
  copy(x.topology_alloc, section('circ.topology.v0.min'));
  if (engine === 'compiled') {
    copy(x.program_alloc, section('circ.program.v0'));
    if (x.selectEngine(1, strict ? 1 : 0) !== 0) throw new Error('selectEngine refused');
  }
  x.init();
  if (x.getSimulationStatus() !== 0) throw new Error(`${engine}: init failed`);
  if (x.getEngine() !== (engine === 'compiled' ? 1 : 0)) throw new Error('wrong engine');
  const buffer = x.outputBuffer();
  return {
    x,
    set(id, value) { if (x.setPin(id, BigInt(value), -1n) !== 0) throw new Error(`setPin ${id} refused`); x.run(); },
    outputs() { const n = x.storeOutputs(); return new BigUint64Array(x.memory.buffer, buffer, n * 2); },
  };
}

function drives(pins, path) {
  const list = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [verb, name, value] = line.trim().split(/\s+/);
    if (verb !== 'set') continue;
    if (!pins.has(name)) throw new Error(`no pin ${name}`);
    list.push([pins.get(name), Number(value)]);
  }
  return list;
}

if (mode === 'check') {
  const pins = rootPins();
  const event = await open('event');
  const compiled = await open('compiled');
  let steps = 0;
  const step = (id, value) => {
    event.set(id, value);
    compiled.set(id, value);
    steps++;
    const a = event.outputs();
    const b = compiled.outputs();
    if (a.length !== b.length) throw new Error('node counts differ');
    for (let i = 0; i < a.length; i += 2) {
      // Equal when the defined bits match and the defined values match.
      if (a[i + 1] !== b[i + 1] || (a[i] & a[i + 1]) !== (b[i] & b[i + 1])) {
        throw new Error(`step ${steps}: node ${i / 2} is ${a[i]}/${a[i + 1]} on the event engine and ${b[i]}/${b[i + 1]} on the compiled engine`);
      }
    }
  };
  for (const [id, value] of drives(pins, arg)) step(id, value);
  const clock = pins.get('clock');
  for (let i = 0; i < Number(cyclesArg); i++) { step(clock, 1); step(clock, 0); }
  if (compiled.x.engineFaultCount() !== 0 || event.x.engineFaultCount() !== 0) throw new Error('unexpected fault');
  const out = pins.get('out');
  console.log(`ok steps=${steps} out=${compiled.x.getOutputValue(out)}`);
} else if (mode === 'fault') {
  const pins = rootPins();
  const pin = pins.get(arg);
  const out = pins.get('out');

  const strict = await open('compiled', true);
  strict.set(pin, 0);
  if (strict.x.getOutputDefined(out) !== 1n || strict.x.getOutputValue(out) !== 0n) throw new Error('strict: out should be a defined 0');
  let trapped = false;
  try { strict.set(pin, 1); } catch (e) { trapped = e instanceof WebAssembly.RuntimeError; }
  if (!trapped) throw new Error('strict: the step should trap');
  if (strict.x.getSimulationStatus() !== 1) throw new Error('strict: status should be 1');
  if (strict.x.engineFaultCount() !== 1) throw new Error('strict: one fault expected');
  const fault = strict.x.engineFault(0);
  const kind = Number(fault >> 56n);
  const size = Number((fault >> 32n) & 0xffffffn);
  if (kind !== 2 || size !== 2) throw new Error(`strict: fault kind ${kind} size ${size}`);
  if (strict.x.getOutputDefined(out) !== 0n) throw new Error('strict: a failed engine reads as undefined');
  if (strict.x.engineFault(1) !== -1n) throw new Error('strict: fault index out of range should be -1');

  const lenient = await open('compiled', false);
  lenient.set(pin, 0);
  lenient.set(pin, 1);
  if (lenient.x.getSimulationStatus() !== 0) throw new Error('lenient: status should stay 0');
  if (lenient.x.engineFaultCount() !== 1) throw new Error('lenient: one warning expected');
  if (lenient.x.getOutputDefined(out) !== 0n) throw new Error('lenient: the loop should be undefined');
  lenient.set(pin, 0);
  lenient.set(pin, 1);
  if (lenient.x.engineFaultCount() !== 1) throw new Error('lenient: a place warns once');
  lenient.set(pin, 0);
  if (lenient.x.getOutputDefined(out) !== 1n) throw new Error('lenient: the loop should recover');

  // The compiled engine must be chosen before init, and needs its program.
  const { exports: late } = await WebAssembly.instantiate(mod, { env });
  if (late.selectEngine(1, 1) !== -2) throw new Error('selectEngine without a program should be -2');
  if (late.selectEngine(7, 1) !== -1) throw new Error('an unknown engine should be -1');
  if (strict.x.selectEngine(0, 1) !== -1) throw new Error('selectEngine after init should be -1');
  console.log('ok');
} else if (mode === 'bench') {
  const pins = rootPins();
  const clock = BigInt(0) + BigInt(pins.get('clock'));
  for (const engine of ['event', 'compiled']) {
    const host = await open(engine);
    for (const [id, value] of drives(pins, arg)) host.set(id, value);
    const cycle = (n) => { for (let i = 0; i < n; i++) { host.x.setPin(Number(clock), 1n, 1n); host.x.run(); host.x.setPin(Number(clock), 0n, 1n); host.x.run(); } };
    cycle(2000);
    const n = Number(cyclesArg);
    let best = Infinity;
    for (let round = 0; round < 5; round++) { const t = performance.now(); cycle(n); best = Math.min(best, performance.now() - t); }
    console.log(`${engine}: ${(best / n * 1000).toFixed(2)} us per cycle (node ${process.version})`);
  }
} else {
  console.error('usage: compiled_engine.mjs check|fault|bench <wasm> ...');
  process.exit(2);
}
