// The Logisim notice: which files raise it, from the compiler's own
// diagnostics (the committed `libcirc.wasm` is proved in `libcirc.test.ts`).
import { describe, expect, test } from 'bun:test';
import { LOGISIM_CODE, logisimFiles } from '../src/scripts/foreign-source.ts';

const row = (code: string, fileName: string) => ({ code, fileName });

describe('foreign-source', () => {
  test('only logisim rows name a file, each file once', () => {
    expect(logisimFiles([])).toEqual([]);
    expect(logisimFiles([row('syntax', 'main.circ'), row('E001', 'main.circ')])).toEqual([]);
    expect(logisimFiles([
      row('E001', 'a.circ'), row(LOGISIM_CODE, 'main.circ'), row(LOGISIM_CODE, 'main.circ'), row(LOGISIM_CODE, 'b.circ'),
    ])).toEqual(['main.circ', 'b.circ']);
  });
});
