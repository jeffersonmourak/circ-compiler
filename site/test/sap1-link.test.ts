// /sap1 forwards to a committed playground link. A link is opaque, so this
// opens it the way the playground would and proves three things: it fits, the
// committed compiler builds it clean, and it carries the count program.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateRawSync, deflateRawSync } from 'node:zlib';
import { SAP1_FRAGMENT } from '../src/content/sap1-link.ts';
import { callOp, instantiateLibcirc } from '../src/scripts/libcirc-abi.ts';
import { decodeShareFaces } from '../src/utils/module-faces.ts';
import { SHARE_CAP, decodeShare, decodeShareImages, decodeShareUi, readHash, shareChars, type DeflateCodec } from '../src/utils/share-link.ts';
import { requestFor, splitFiles } from '../src/utils/split-files.ts';

const codec: DeflateCodec = {
  deflateRaw: async (bytes) => new Uint8Array(deflateRawSync(bytes)),
  inflateRaw: async (bytes) => new Uint8Array(inflateRawSync(bytes)),
};
const SITE = resolve(import.meta.dir, '..');

describe('the /sap1 link', () => {
  test('fits in a link', () => {
    const intent = readHash(SAP1_FRAGMENT);
    expect(intent.unknown).toBeUndefined();
    expect(shareChars(intent)).toBeLessThanOrEqual(SHARE_CAP);
  });

  test('opens the panels a visitor needs, on the compiled engine: Data in decimal, and Clock on the clock pin at 200 Hz', () => {
    expect(decodeShareUi(readHash(SAP1_FRAGMENT).ui)).toEqual({ view: 'live', data: true, base: 'decimal', clock: true, pin: 'clock', hz: 200, engine: 'compiled' });
  });

  test('draws the output register as a decimal number readout reading q', async () => {
    expect(SAP1_FRAGMENT.endsWith('&face=output_register.circ:number,value~q')).toBe(true);
    expect(decodeShareFaces(readHash(SAP1_FRAGMENT).face)).toEqual({ 'output_register.circ': { face: 'number', ports: { value: 'q' } } });
    // The module is in the link, and has the port the face reads.
    const decoded = await decodeShare(SAP1_FRAGMENT, codec);
    if (!decoded.ok) throw new Error(decoded.reason);
    const register = splitFiles(decoded.source).find((f) => f.name === 'output_register.circ');
    expect(register?.body).toContain('output[8] q(');
  });

  test('opens as the computer, root last, with the count program in the ram', async () => {
    const decoded = await decodeShare(SAP1_FRAGMENT, codec);
    if (!decoded.ok) throw new Error(decoded.reason);
    const files = splitFiles(decoded.source);
    expect(files).toHaveLength(14);
    expect(files[files.length - 1].name).toBe('computer.circ');
    // The first thing a visitor reads says how to see it run.
    expect(files[files.length - 1].body).toContain('To see it run in the playground');
    expect(await decodeShareImages(SAP1_FRAGMENT, codec)).toEqual({
      ok: true,
      images: { 'ram.circ': { cells: 'e02f74603fe080640000000000000001' } },
    });
  });

  test.skipIf(process.env.SKIP_LIBCIRC_TEST === '1')('compiles clean with the committed libcirc.wasm', async () => {
    const decoded = await decodeShare(SAP1_FRAGMENT, codec);
    if (!decoded.ok) throw new Error(decoded.reason);
    const wasm = await instantiateLibcirc(readFileSync(resolve(SITE, 'public/wasm/libcirc.wasm')));
    const request = requestFor(splitFiles(decoded.source));
    const analysis = JSON.parse(new TextDecoder().decode(callOp(wasm, 'analyze', request).bytes)) as { diagnostics: unknown[] };
    expect(analysis.diagnostics).toEqual([]);
    expect(callOp(wasm, 'compile', request).status).toBe(0);
  });

  test('the built page forwards to it', () => {
    let html: string;
    try {
      html = readFileSync(resolve(SITE, 'dist/sap1/index.html'), 'utf8');
    } catch {
      return; // no build: the island tests skip the same way
    }
    expect(html).toContain(`playground/${SAP1_FRAGMENT}`);
    expect(html).toContain('location.replace(target)');
    expect(html).toContain('http-equiv="refresh"');
  });
});
