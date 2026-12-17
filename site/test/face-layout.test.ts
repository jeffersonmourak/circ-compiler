// What a face does to a chip's box, over the real compiler and the real
// layout: a face that binds resizes the chip, and one that cannot bind leaves
// it the plain box it was, so the message has a box of the usual size to sit
// under and the circuit is no wider than it is with no face at all.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CircRuntime, buildLayout } from 'circ-renderer';
import { bindFace } from 'circ-renderer/faces';
import { callOp, instantiateLibcirc, type LibcircExports } from '../src/scripts/libcirc-abi.ts';
import { attachmentOf, type FaceEntry } from '../src/utils/module-faces.ts';
import { requestFor } from '../src/utils/split-files.ts';

const skip = process.env.SKIP_LIBCIRC_TEST === '1';
let cached: Promise<LibcircExports> | null = null;
const lib = () => (cached ??= instantiateLibcirc(readFileSync(resolve(import.meta.dir, '..', 'public', 'wasm', 'libcirc.wasm'))));

const FILES = [
  { name: 'digit.circ', body: 'input[7] seg\nled[7] lit(in=seg)\n' },
  { name: 'readout.circ', body: 'input[8] q\nled[8] lit(in=q)\n' },
  { name: 'main.circ', body: 'import digit "digit.circ"\nimport readout "readout.circ"\ninput[7] s\ninput[8] n\ndigit d(seg=s)\nreadout r(q=n)\n' },
];

type Chip = { name?: string; width: number; height: number; faced?: boolean };

/** The layout the Live canvas builds, faces keyed here by import name. The
 *  hook is the canvas's own rule (circ-renderer `canvas.ts`, `layoutOptions`):
 *  a face that binds answers with its size, one that cannot answers nothing. */
async function layoutWith(faces: Record<string, FaceEntry>) {
  const out = callOp(await lib(), 'compile', requestFor(FILES, undefined, 'main.circ'));
  expect(out.status).toBe(0);
  const runtime = await CircRuntime.loadFromBytes(out.bytes, { noInitialPinDrive: true });
  const problems: Record<string, string> = {};
  const layout = buildLayout(runtime.topology, {
    rowGutter: 2,
    chipFace: (chip) => {
      const attachment = attachmentOf(faces[chip.subcircuit] ?? null);
      if (!attachment) return undefined;
      const binding = bindFace(attachment, chip);
      if (!binding.ok) { problems[chip.name] = binding.problem; return undefined; }
      return attachment.face.size(binding.widths, attachment.options ?? {});
    },
  });
  const chip = (name: string) => (layout.components as unknown as Chip[]).find((c) => c.name === name)!;
  return { layout, chip, problems };
}

describe.skipIf(skip)('a face and the size of its chip', () => {
  test('a chip whose face cannot bind keeps the size of its plain box', async () => {
    const plain = await layoutWith({});
    // `number` asks for `value`; readout.circ has `q` and no port map.
    const broken = await layoutWith({ readout: { face: 'number' } });
    expect(broken.problems).toEqual({ r: 'number: needs value[1..64]' });
    expect(broken.chip('r').faced).toBeFalsy();
    expect([broken.chip('r').width, broken.chip('r').height]).toEqual([plain.chip('r').width, plain.chip('r').height]);
    // Nothing else moved either: the circuit is the one drawn with no face.
    expect([broken.layout.width, broken.layout.height]).toEqual([plain.layout.width, plain.layout.height]);
    expect(broken.layout.components).toEqual(plain.layout.components);
  });

  test('the wrong width is the same case', async () => {
    const plain = await layoutWith({});
    const broken = await layoutWith({ readout: { face: 'seven-segment', ports: { seg: 'q' } } });
    expect(broken.problems).toEqual({ r: 'seven-segment: q is 8 bits wide, needs 7' });
    expect(broken.layout.components).toEqual(plain.layout.components);
  });

  test('a face that binds does size its chip, so the test above measures something', async () => {
    const plain = await layoutWith({});
    const bound = await layoutWith({ readout: { face: 'number', ports: { value: 'q' } }, digit: { face: 'seven-segment' } });
    expect(bound.problems).toEqual({});
    expect(bound.chip('r').faced).toBe(true);
    expect(bound.chip('d').faced).toBe(true);
    expect([bound.chip('r').width, bound.chip('r').height]).not.toEqual([plain.chip('r').width, plain.chip('r').height]);
  });

  test('a face switched off is the plain box too', async () => {
    const plain = await layoutWith({});
    const off = await layoutWith({ readout: { face: 'number', ports: { value: 'q' }, off: true } });
    expect(off.layout.components).toEqual(plain.layout.components);
  });
});
