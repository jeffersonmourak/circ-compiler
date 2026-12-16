// `bun test` proof over the COMMITTED public/wasm/libcirc.wasm: the module
// the site ships compiles what the site shows. Honours SKIP_LIBCIRC_TEST=1
// on hosts where the wasm32 runtime misbehaves (see pr-tests.yml).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { callOp, callVersion, instantiateLibcirc, type LibcircExports } from '../src/scripts/libcirc-abi.ts';
import { examples } from '../src/content/examples.ts';
import { tour } from '../src/content/tour.ts';
import { splitFiles, requestFor } from '../src/utils/split-files.ts';
import { fromSource, toSource } from '../src/scripts/file-tabs.ts';
import { CircRuntime, buildLayout } from 'circ-renderer';
import { SimSession } from '../src/scripts/sim-session.ts';
import { declsFor, linkLayout, type LayoutLike } from '../src/scripts/source-link.ts';
import type { Analysis } from '../src/scripts/circ-diagnostics.ts';
import { LOGISIM_CODE } from '../src/scripts/foreign-source.ts';

const skip = process.env.SKIP_LIBCIRC_TEST === '1';
const wasmPath = resolve(import.meta.dir, '..', 'public', 'wasm', 'libcirc.wasm');
const manifest = JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'public', 'wasm', 'libcirc.manifest.json'), 'utf8'));

let cached: Promise<LibcircExports> | null = null;
const lib = () => (cached ??= instantiateLibcirc(readFileSync(wasmPath)));
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const single = (source: string) => ({ root: '/playground/main.circ', files: { '/playground/main.circ': source } });

const RUNTIME_IMPORTS = {
  env: {
    print: () => {}, printFmt: () => {}, flushBuffer: () => {},
    _log: () => {}, _log_flush: () => {}, _log_set_name: () => {},
    debugEnabled: () => 0, onDebugLog: () => {},
  },
};

describe.skipIf(skip)('libcirc.wasm', () => {
  test('circ_version matches the committed manifest', async () => {
    const w = await lib();
    const v = callVersion(w);
    expect(v.status).toBe(0);
    const json = JSON.parse(text(v.bytes));
    for (const key of ['version', 'revision', 'topology_version', 'full_version', 'parser', 'parser_runtime_sha256', 'grammar_sha256']) {
      expect(json[key]).toEqual(manifest[key]);
    }
    expect(manifest.bytes).toBe(readFileSync(wasmPath).length);
  });

  test('compiles the inverter into an artifact with both custom sections', async () => {
    const w = await lib();
    const out = callOp(w, 'compile', single(examples[0].source));
    expect(out.status).toBe(0);
    const mod = await WebAssembly.compile(out.bytes);
    const min = WebAssembly.Module.customSections(mod, 'circ.topology.v0.min');
    const full = WebAssembly.Module.customSections(mod, 'circ.topology.v0.full');
    expect(min.length).toBe(1);
    expect(full.length).toBe(1);
    expect(new Uint8Array(full[0])[4]).toBe(manifest.full_version);
    const names = WebAssembly.Module.exports(mod).map((e) => e.name);
    for (const n of ['topology_alloc', 'init', 'run', 'setPin', 'getOutputValue', 'getOutputDefined']) expect(names).toContain(n);

    // Drive it: the inverter's input is component 0 and its output component 1.
    const instance = await WebAssembly.instantiate(mod, RUNTIME_IMPORTS);
    const x = instance.exports as any;
    const topo = new Uint8Array(min[0]);
    const ptr = x.topology_alloc(topo.length);
    new Uint8Array(x.memory.buffer).set(topo, ptr);
    x.init();
    x.setPin(0, 1n, 1n);
    x.run();
    expect(x.getOutputValue(1)).toBe(0n);
    x.setPin(0, 0n, 1n);
    x.run();
    expect(x.getOutputValue(1)).toBe(1n);
  });

  test('compiles tour step 6 with the last // name.circ file as root', async () => {
    const w = await lib();
    const step = tour[5];
    // Through the tab model, which is what the page now drives requests from.
    const tabs = fromSource(step.source);
    const files = tabs.files;
    expect(files.map((f) => f.name)).toEqual(['half_adder.circ', 'root.circ']);
    // The tab set is a lossless view of the source it came from.
    expect(toSource(tabs)).toBe(step.source);
    expect(requestFor(files)).toEqual(requestFor(splitFiles(step.source)));
    const out = callOp(w, 'compile', requestFor(files));
    expect(out.status).toBe(0);
    const mod = await WebAssembly.compile(out.bytes);
    const full = new TextDecoder('latin1').decode(WebAssembly.Module.customSections(mod, 'circ.topology.v0.full')[0]);
    expect(full).toContain('ha1');
    expect(full).toContain('ha2');
    expect(full).toContain('half_adder');
  });

  test('compiles a builtin-using single file with no import', async () => {
    // Tour step 5's half-adder with its `import xor` line deleted: the compile
    // fast path is usage-aware, so the implicit builtin resolves.
    const w = await lib();
    const source = tour[4].source.replace(/^import xor .*\n/m, '');
    expect(source).not.toContain('import');
    expect(source).toContain('xor s(');
    const out = callOp(w, 'compile', single(source));
    expect(out.status).toBe(0);
    const mod = await WebAssembly.compile(out.bytes);
    expect(WebAssembly.Module.customSections(mod, 'circ.topology.v0.min').length).toBe(1);
    expect(WebAssembly.Module.customSections(mod, 'circ.topology.v0.full').length).toBe(1);
  });

  test('each file is an independent circuit with its own layout, inputs and source links', async () => {
    const w = await lib();
    const files = splitFiles(tour[5].source);
    for (const file of files) {
      const request = requestFor(files, undefined, file.name);
      const analysis = callOp(w, 'analyze', request);
      expect(analysis.status).toBe(0);
      const decls = declsFor(JSON.parse(text(analysis.bytes)) as Analysis, request.root);
      const out = callOp(w, 'compile', request);
      expect(out.status).toBe(0);
      const runtime = await CircRuntime.loadFromBytes(out.bytes, { noInitialPinDrive: true });
      const links = linkLayout(decls, buildLayout(runtime.topology, {}) as unknown as LayoutLike);
      expect(links.unlinked).toEqual([]);
      const child = file.name === 'half_adder.circ';
      expect(links.byName.has('ha1')).toBe(!child);
      expect(links.byName.has('carry')).toBe(child);
      const session = await SimSession.build({ bytes: out.bytes, load: async () => runtime, bootLow: true });
      try {
        expect(session.pins.filter((p) => p.kind === 'in').map((p) => p.name)).toEqual(child ? ['a', 'b'] : ['a', 'b', 'cin']);
        expect(session.set('a', 1n).ok).toBe(true);
        expect(session.set('b', 1n).ok).toBe(true);
        expect(session.get('sum')).toMatchObject({ ok: true, value: { value: 0n, defined: 1n } });
        expect(session.get(child ? 'carry' : 'cout')).toMatchObject({ ok: true, value: { value: 1n, defined: 1n } });
        if (child) expect(session.set('cin', 1n)).toMatchObject({ ok: false, code: 'E_NOPIN' });
      } finally { session.destroy(); }
    }
  });

  test('an active imported file resolves its own siblings without compiling a broken parent', async () => {
    const w = await lib();
    const files = [
      { name: 'leaf.circ', body: 'input x\nnot inv(in=x)\noutput y(in=inv.out)\n' },
      { name: 'child.circ', body: 'import leaf "leaf.circ"\ninput a\nleaf stage(x=a)\noutput result(in=stage.y)\n' },
      { name: 'main.circ', body: 'not broken(\n' },
    ];
    expect(callOp(w, 'compile', requestFor(files)).status).toBe(1);
    const request = requestFor(files, { format: 'json' }, 'child.circ');
    expect(callOp(w, 'compile', requestFor(files, undefined, 'child.circ')).status).toBe(0);
    const table = callOp(w, 'truth_table', request);
    expect(table.status).toBe(0);
    expect(JSON.parse(text(table.bytes))).toMatchObject({ inputs: ['a'], outputs: ['result'], rows: [{ in: [0], out: [1] }, { in: [1], out: [0] }] });
  });

  test('a broken source yields status 1 with a syntax diagnostic', async () => {
    const w = await lib();
    const out = callOp(w, 'compile', single('input a\nnot n(in=a\n'));
    expect(out.status).toBe(1);
    const json = JSON.parse(text(out.bytes));
    expect(json.files[0].path).toBe('/playground/main.circ');
    const syntax = json.diagnostics.find((d: any) => d.code === 'syntax');
    expect(syntax.severity).toBe('error');
    expect(syntax.message).toBe("expected ')' to close the connection list");
    expect(syntax.range).toEqual({ start_line: 3, start_col: 1, end_line: 3, end_col: 2 });
  });
});

describe.skipIf(skip)('libcirc.wasm modes', () => {
  const rtrimLines = (s: string) => s.replace(/\n+$/, '').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n');

  test('a Logisim project is one logisim diagnostic, not a syntax error per line', async () => {
    const w = await lib();
    const logisim = readFileSync(resolve(import.meta.dir, '..', '..', 'tests', 'fixtures', 'foreign', 'logisim_project.circ'), 'utf8');
    for (const op of ['analyze', 'compile'] as const) {
      const out = callOp(w, op, single(logisim));
      expect(out.status).toBe(op === 'analyze' ? 0 : 1);
      const analysis = JSON.parse(text(out.bytes)) as Analysis;
      expect(analysis.diagnostics.length).toBe(1);
      expect(analysis.diagnostics[0].code).toBe(LOGISIM_CODE);
      expect(analysis.diagnostics[0].range).toEqual({ start_line: 1, start_col: 1, end_line: 1, end_col: 55 });
    }
  });

  test('preview text equals the examples\' preview fields', async () => {
    const w = await lib();
    for (const ex of examples) {
      const out = callOp(w, 'preview', requestFor(splitFiles(ex.source), { color: 'never' }));
      expect(out.status).toBe(0);
      // The compiler right-pads rows; the committed previews are trimmed.
      expect(rtrimLines(text(out.bytes))).toBe(rtrimLines(ex.preview));
    }
  });

  test('half-adder truth table as JSON', async () => {
    const w = await lib();
    const half = examples.find((e) => e.slug === 'half-adder')!;
    const out = callOp(w, 'truth_table', requestFor(splitFiles(half.source), { format: 'json' }));
    expect(out.status).toBe(0);
    const table = JSON.parse(text(out.bytes));
    expect(table.inputs).toEqual(['a', 'b']);
    expect(table.outputs).toEqual(['sum', 'carry']);
    expect(table.rows.length).toBe(4);
    const row = table.rows.find((r: any) => r.in[0] === 1 && r.in[1] === 1);
    expect(row.out).toEqual([0, 1]);
  });

  test('a truth table over the cap is refused with status 3', async () => {
    const w = await lib();
    const out = callOp(w, 'truth_table', {
      ...single('input[13] a\noutput[13] o(in=a)\n'),
      options: { truth_table_cap: 12 },
    });
    expect(out.status).toBe(3);
    expect(JSON.parse(text(out.bytes)).error).toContain('13 input bits');
  });

  test('repeated compiles keep linear memory bounded', async () => {
    const w = await lib();
    const req = single(examples[0].source);
    callOp(w, 'compile', req);
    const first = w.memory.buffer.byteLength;
    for (let i = 0; i < 50; i++) expect(callOp(w, 'compile', req).status).toBe(0);
    expect(w.memory.buffer.byteLength).toBeLessThanOrEqual(first * 2);
  });
});
