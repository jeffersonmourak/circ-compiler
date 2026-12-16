// Source that is not circ at all. Logisim saves its XML projects under the
// same `.circ` extension, and people paste them here. The compiler reports
// such a file as ONE diagnostic with the code below, in place of a syntax
// error per line; the playground answers it with a notice that says what
// the file is, where a row in the diagnostics list would not be read.

/** The diagnostic code libcirc gives a Logisim project (`DOCS/analyze-api.md`). */
export const LOGISIM_CODE = 'logisim';

/** The files the compiler called Logisim projects, each once, in list order. */
export function logisimFiles(rows: readonly { code: string; fileName: string }[]): string[] {
  const names: string[] = [];
  for (const row of rows) {
    if (row.code === LOGISIM_CODE && !names.includes(row.fileName)) names.push(row.fileName);
  }
  return names;
}
