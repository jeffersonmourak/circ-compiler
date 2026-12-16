// The session over the real thing: an artifact compiled by the committed
// libcirc.wasm from the same fixtures `--sim`'s golden test drives, loaded
// into the renderer's CircRuntime. The stub tests prove what the session
// asks of a runtime; this proves the runtime answers as the CLI does.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CircRuntime } from 'circ-renderer';
import { callOp, instantiateLibcirc, type LibcircExports } from '../src/scripts/libcirc-abi.ts';
import { SimSession } from '../src/scripts/sim-session.ts';

const skip = process.env.SKIP_LIBCIRC_TEST === '1';
const REPO = resolve(import.meta.dir, '..', '..');
const wasmPath = resolve(import.meta.dir, '..', 'public', 'wasm', 'libcirc.wasm');

let cached: Promise<LibcircExports> | null = null;
const lib = () => (cached ??= instantiateLibcirc(readFileSync(wasmPath)));

/** Compile one fixture circuit the way the playground compiles a single file. */
async function artifact(name: string): Promise<Uint8Array> {
  const source = readFileSync(resolve(REPO, 'tests', 'fixtures', 'circuits', name), 'utf8');
  const out = callOp(await lib(), 'compile', { root: '/playground/main.circ', files: { '/playground/main.circ': source } });
  expect(out.status).toBe(0);
  return out.bytes;
}

// Floating pins after init, as `--sim` has them: the renderer's default drives
// every input low at load, which would make a first `set clk 1` an edge the
// CLI's transcript does not see.
const load = (bytes: Uint8Array) => CircRuntime.loadFromBytes(bytes, { noInitialPinDrive: true });
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

describe.skipIf(skip)('the session over a compiled artifact', () => {
  test('and_gate: the --sim transcript scenario, through CircRuntime', async () => {
    const session = await SimSession.build({ bytes: await artifact('and_gate.circ'), load });
    expect(session.pins.map((p) => `${p.name} ${p.kind} ${p.width}`)).toEqual(['a in 1', 'b in 1', 'out out 1']);
    expect(session.mems).toEqual([]);
    // Before any drive every pin is unknown, as after `init()`.
    const fresh = session.get('out');
    expect(fresh.ok && fresh.value.defined).toBe(0n);
    expect(session.set('a', 1n)).toEqual({ ok: true });
    expect(session.set('b', 1n)).toEqual({ ok: true });
    const out = session.get('out');
    expect(out.ok && out.value).toEqual({ value: 1n, defined: 1n, width: 1 });
    // An input reads back as driven.
    const a = session.get('a');
    expect(a.ok && a.value).toEqual({ value: 1n, defined: 1n, width: 1 });
    const vec = session.eval([{ pin: 'a', value: 1n }, { pin: 'b', value: 0n }], ['out']);
    expect(vec.ok && vec.values[0].value).toEqual({ value: 0n, defined: 1n, width: 1 });
    session.destroy();
  });

  test('sim_rom_pc_walk: the preload lands at build, a poke is mid-session, reset restores', async () => {
    const image = readFileSync(resolve(REPO, 'tests', 'fixtures', 'mem', 'rom_pc_walk.bin'));
    const bytes = await artifact('sim_rom_pc_walk.circ');
    const session = await SimSession.build({
      bytes,
      load,
      roms: [{ name: 'code', kind: 'rom', width: 8, addrWidth: 4 }],
      images: new Map([['code', hex(new Uint8Array(image))]]),
    });
    expect(session.mems).toEqual([{ name: 'code', id: session.mems[0].id, kind: 'rom', width: 8, addrWidth: 4 }]);
    expect(session.runtime.hasMemory).toBe(true);
    // Every word of the image is where the file put it.
    for (let addr = 0; addr < image.length; addr++) {
      const cell = session.peek('code', BigInt(addr));
      expect(cell.ok && cell.value).toEqual({ value: BigInt(image[addr]), defined: 0xffn, width: 8 });
    }
    // The rom reads asynchronously: driving pc settles instr to the cell.
    expect(session.set('pc', 3n)).toEqual({ ok: true });
    const instr = session.get('instr');
    expect(instr.ok && instr.value).toEqual({ value: BigInt(image[3]), defined: 0xffn, width: 8 });
    // A poke settles too, and is dropped by reset while the preload survives.
    expect(session.poke('code', 3n, 0x2an)).toEqual({ ok: true });
    const poked = session.get('instr');
    expect(poked.ok && poked.value.value).toBe(0x2an);
    const events: string[] = [];
    session.subscribe((e) => events.push(e.kind));
    await session.reset();
    expect(events).toEqual(['rebuilt']);
    const restored = session.peek('code', 3n);
    expect(restored.ok && restored.value.value).toBe(BigInt(image[3]));
    const pc = session.get('pc');
    expect(pc.ok && pc.value.defined).toBe(0n);
    // The whole memory stores back: the file's words, then unknown words as zero.
    const stored = session.storeImage('code');
    expect(stored.ok && stored.bytes.length).toBe(16);
    expect(stored.ok && Array.from(stored.bytes.slice(0, image.length))).toEqual(Array.from(image));
    expect(stored.ok && Array.from(stored.bytes.slice(image.length)).every((b) => b === 0)).toBe(true);
    session.destroy();
  });

  // ---- kept ram images: restored on reset for a ram that has one, and for no other

  const RAM_SOURCE = 'input[4] a\ninput[8] d\ninput we\ninput clk\nram data[8, 4](addr = a, din = d, we = we, clk = clk)\noutput[8] q(in = data.out)\n';
  const ramShape = { name: 'data', kind: 'ram' as const, width: 8, addrWidth: 4 };
  const compile = async (files: Record<string, string>, root: string) => {
    const out = callOp(await lib(), 'compile', { root, files });
    expect(out.status).toBe(0);
    return out.bytes;
  };
  const cell = (session: SimSession, name: string, addr: bigint) => {
    const r = session.peek(name, addr);
    if (!r.ok) throw new Error(`peek ${name} failed`);
    return r.value.defined === 0n ? null : Number(r.value.value);
  };

  test('a ram with a kept image starts from it, and a reset restores it', async () => {
    const session = await SimSession.build({
      bytes: await compile({ '/playground/main.circ': RAM_SOURCE }, '/playground/main.circ'),
      load,
      roms: [ramShape],
      images: new Map([['data', 'e0 2f 74']]),
    });
    expect([0n, 1n, 2n, 3n].map((addr) => cell(session, 'data', addr))).toEqual([0xe0, 0x2f, 0x74, null]);
    // The circuit runs: one word overwritten, one written past the image.
    expect(session.poke('data', 1n, 0x11n, 0xffn).ok).toBe(true);
    expect(session.poke('data', 5n, 0x55n, 0xffn).ok).toBe(true);
    // A face re-applying images after an edit elsewhere leaves the ram as
    // the circuit has it: only a build and a reset write a kept image.
    expect(session.applyPreloads().applied).toEqual([]);
    expect([1n, 5n].map((addr) => cell(session, 'data', addr))).toEqual([0x11, 0x55]);
    await session.reset();
    expect([0n, 1n, 2n, 3n, 5n].map((addr) => cell(session, 'data', addr))).toEqual([0xe0, 0x2f, 0x74, null, null]);
    session.destroy();
  });

  test('a ram with no kept image starts empty, and a reset empties it', async () => {
    const bytes = await compile({ '/playground/main.circ': RAM_SOURCE }, '/playground/main.circ');
    // No image at all, and an image the reader emptied: the same ram.
    for (const images of [new Map<string, string>(), new Map([['data', '']])]) {
      const session = await SimSession.build({ bytes, load, roms: [ramShape], images });
      expect(cell(session, 'data', 0n)).toBeNull();
      expect(session.loadImage('data', new Uint8Array([0xab, 0xcd])).ok).toBe(true);
      expect(cell(session, 'data', 1n)).toBe(0xcd);
      await session.reset();
      expect([0n, 1n].map((addr) => cell(session, 'data', addr))).toEqual([null, null]);
      session.destroy();
    }
  });

  test('a kept image reaches a ram inside an imported file, and a ram beside it without one stays empty', async () => {
    const files = {
      '/playground/store.circ': 'input[4] addr\ninput[8] d\ninput we, clk\nram cells[8, 4](addr = addr, din = d, we = we, clk = clk)\noutput[8] q(in = cells.out)\n',
      '/playground/scratch.circ': 'input[4] addr\ninput[8] d\ninput we, clk\nram cells[8, 4](addr = addr, din = d, we = we, clk = clk)\noutput[8] q(in = cells.out)\n',
      '/playground/main.circ': 'import store "store.circ"\nimport scratch "scratch.circ"\ninput[4] addr\ninput[8] d\ninput we, clk\nstore program(addr = addr, d = d, we = we, clk = clk)\nscratch work(addr = addr, d = d, we = we, clk = clk)\noutput[8] p(in = program.q)\noutput[8] w(in = work.q)\n',
    };
    const bytes = await compile(files, '/playground/main.circ');
    const analysis = JSON.parse(new TextDecoder().decode(callOp(await lib(), 'analyze', { root: '/playground/main.circ', files }).bytes)) as { files: { file_id: number; path: string }[] };
    const session = await SimSession.build({
      bytes,
      load,
      importedImages: {
        files: new Map(analysis.files.map((f) => [f.file_id, f.path])),
        images: new Map([['/playground/store.circ', new Map([['cells', 'e02f7460']])]]),
      },
    });
    // Neither ram is a root memory, so the pins are the way in.
    const read = (pin: string, addr: bigint) => {
      expect(session.set('addr', addr)).toEqual({ ok: true });
      const r = session.get(pin);
      if (!r.ok) throw new Error(`get ${pin} failed`);
      return r.value.defined === 0n ? null : Number(r.value.value);
    };
    const write = (addr: bigint, value: bigint) => {
      for (const [pin, v] of [['clk', 0n], ['addr', addr], ['d', value], ['we', 1n], ['clk', 1n], ['clk', 0n], ['we', 0n]] as const) {
        expect(session.set(pin, v)).toEqual({ ok: true });
      }
    };
    expect(session.mems).toEqual([]);
    expect([0n, 3n, 4n].map((addr) => read('p', addr))).toEqual([0xe0, 0x60, null]);
    expect(read('w', 0n)).toBeNull();
    // Both rams take the same write; only the one with a kept image comes back.
    write(0n, 0x99n);
    expect([read('p', 0n), read('w', 0n)]).toEqual([0x99, 0x99]);
    await session.reset();
    expect([read('p', 0n), read('p', 3n), read('w', 0n)]).toEqual([0xe0, 0x60, null]);
    session.destroy();
  });

  test('bootLow is the page\'s boot, and reset is the protocol\'s', async () => {
    const session = await SimSession.build({ bytes: await artifact('and_gate.circ'), load, bootLow: true });
    for (const name of ['a', 'b', 'out']) {
      const r = session.get(name);
      expect(r.ok && r.value).toEqual({ value: 0n, defined: 1n, width: 1 });
    }
    await session.reset();
    for (const name of ['a', 'b', 'out']) {
      const r = session.get(name);
      expect(r.ok && r.value.defined).toBe(0n);
    }
    session.destroy();
  });
});
