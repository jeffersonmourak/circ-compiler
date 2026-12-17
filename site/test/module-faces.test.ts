// Chip faces as plain data: the stored shape, following a project through a
// duplicate, a rename and a delete, binding to a module's ports, the content
// path, and the `&face=` text of a share link.
import { describe, expect, test } from 'bun:test';
import {
  NO_FACE, attachmentOf, bindingProblem, cardFaces, copyFaces, decodeShareFaces, dropFaces, encodeShareFaces, facesOf,
  moveFace, normalizeFaceEntry, normalizeModuleFaces, setFace, type FaceEntry,
} from '../src/utils/module-faces.ts';
import { sourceImageKey } from '../src/utils/source-images.ts';
import {
  createScratch, defaultEnvelope, deleteScratch, duplicateScratch, normalize, readEnvelope, writeEnvelope, type StorageLike,
} from '../src/utils/playground-store.ts';
import { joinFiles, splitFiles } from '../src/utils/split-files.ts';
import { SHARE_CAP, encodeShare, readHash } from '../src/utils/share-link.ts';

const memoryStorage = (): StorageLike => {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
};

const SOURCE = joinFiles([
  { name: 'digit.circ', body: 'input[7] seg\nled[7] lit(in=seg)\n' },
  { name: 'count.circ', body: 'input[8] q\nled[8] lit(in=q)\n' },
  { name: 'main.circ', body: 'import digit "digit.circ"\nimport count "count.circ"\ninput[7] s\ninput[8] n\ndigit d(seg=s)\ncount c(q=n)\n' },
]);
const names = (source: string) => splitFiles(source).map((f) => f.name);
const DIGIT: FaceEntry = { face: 'seven-segment' };
const COUNT: FaceEntry = { face: 'number', ports: { value: 'q' }, options: { base: 'hex' } };

describe('the stored shape', () => {
  test('an entry keeps the ports its face has and the options it accepts, and nothing else', () => {
    expect(normalizeFaceEntry({ face: 'number', ports: { value: 'q', bogus: 'x', }, options: { base: 'hex', columns: 3 }, extra: 1 }))
      .toEqual({ face: 'number', ports: { value: 'q' }, options: { base: 'hex' } });
    // A port mapped to its own name, and an option at its default, say nothing.
    expect(normalizeFaceEntry({ face: 'number', ports: { value: 'value' }, options: { base: 'dec' } })).toEqual({ face: 'number' });
    expect(normalizeFaceEntry({ face: 'dot-matrix', options: { columns: '5' } })).toEqual({ face: 'dot-matrix', options: { columns: 5 } });
    expect(normalizeFaceEntry({ face: 'dot-matrix', options: { columns: 0 } })).toEqual({ face: 'dot-matrix' });
    expect(normalizeFaceEntry({ face: 'seven-segment', ports: { seg: 'not a name' }, off: true })).toEqual({ face: 'seven-segment', off: true });
    expect(normalizeFaceEntry({ face: 'seven-segment', off: 'yes' })).toEqual({ face: 'seven-segment' });
  });

  test('what is not an entry is dropped, and a face a later build knows keeps its name', () => {
    expect(normalizeFaceEntry(null)).toBeNull();
    expect(normalizeFaceEntry({ face: 7 })).toBeNull();
    expect(normalizeFaceEntry({ face: 'Not A Name' })).toBeNull();
    expect(normalizeFaceEntry({ face: 'oscilloscope', ports: { x: 'y' }, options: { a: 1 } })).toEqual({ face: 'oscilloscope' });
    expect(normalizeModuleFaces({ a: DIGIT, b: 'x', c: { face: '' }, d: [] })).toEqual({ a: DIGIT });
    expect(normalizeModuleFaces([DIGIT])).toEqual({});
    expect(normalizeModuleFaces(undefined)).toEqual({});
  });

  test('the envelope carries faces, defaults to none, and survives storage', () => {
    expect(defaultEnvelope().moduleFaces).toEqual({});
    // An envelope written before faces existed reads with none.
    const { moduleFaces: _dropped, ...older } = defaultEnvelope();
    expect(normalize(older).envelope.moduleFaces).toEqual({});

    const env = defaultEnvelope();
    setFace(env, 'scratch:a', 'count.circ', COUNT);
    env.moduleFaces.junk = { face: 5 } as unknown as FaceEntry;
    const storage = memoryStorage();
    expect(writeEnvelope(env, storage).ok).toBe(true);
    expect(readEnvelope(storage).envelope.moduleFaces).toEqual({ [sourceImageKey('scratch:a', 'count.circ')]: COUNT });
  });
});

describe('faces follow a project', () => {
  /** A stored project wearing two faces, as the page would have left it. */
  function seeded() {
    const env = defaultEnvelope();
    const made = createScratch(env.scratch, { name: 'displays', source: SOURCE, now: 1, keep: null });
    env.scratch = made.list;
    const id = made.created!.id;
    setFace(env, id, 'digit.circ', DIGIT);
    setFace(env, id, 'count.circ', COUNT);
    return { env, id };
  }

  test('a duplicate wears the same faces, as its own copies', () => {
    const { env, id } = seeded();
    const dup = duplicateScratch(env.scratch, id, { now: 2 })!;
    env.scratch = dup.list;
    const copy = dup.created!.id;
    copyFaces(env, id, copy, names(dup.created!.source));
    expect(facesOf(env.moduleFaces, copy, names(SOURCE))).toEqual({ 'digit.circ': DIGIT, 'count.circ': COUNT });
    // Its own: changing the copy leaves the original alone.
    env.moduleFaces[sourceImageKey(copy, 'count.circ')].options!.base = 'bin';
    expect(facesOf(env.moduleFaces, id, names(SOURCE))['count.circ']).toEqual(COUNT);

    // And both survive a write and a read.
    const storage = memoryStorage();
    writeEnvelope(env, storage);
    const back = readEnvelope(storage).envelope;
    expect(Object.keys(facesOf(back.moduleFaces, copy, names(SOURCE))).sort()).toEqual(['count.circ', 'digit.circ']);
    expect(facesOf(back.moduleFaces, id, names(SOURCE))).toEqual({ 'digit.circ': DIGIT, 'count.circ': COUNT });
  });

  test('a deleted project takes its faces with it and leaves the others', () => {
    const { env, id } = seeded();
    const dup = duplicateScratch(env.scratch, id, { now: 2 })!;
    env.scratch = dup.list;
    const copy = dup.created!.id;
    copyFaces(env, id, copy, names(SOURCE));

    dropFaces(env, id, names(SOURCE));
    env.scratch = deleteScratch(env.scratch, id);
    expect(facesOf(env.moduleFaces, id, names(SOURCE))).toEqual({});
    expect(Object.keys(env.moduleFaces)).toHaveLength(2);
    expect(facesOf(env.moduleFaces, copy, names(SOURCE))).toEqual({ 'digit.circ': DIGIT, 'count.circ': COUNT });
  });

  test('a renamed file keeps its face, and a deleted file loses it', () => {
    const { env, id } = seeded();
    moveFace(env, id, 'count.circ', 'tally.circ');
    expect(facesOf(env.moduleFaces, id, ['count.circ', 'tally.circ', 'digit.circ'])).toEqual({ 'tally.circ': COUNT, 'digit.circ': DIGIT });
    // Renaming a file with no face makes none.
    moveFace(env, id, 'main.circ', 'top.circ');
    expect(Object.keys(env.moduleFaces)).toHaveLength(2);
    dropFaces(env, id, ['digit.circ']);
    expect(facesOf(env.moduleFaces, id, ['tally.circ', 'digit.circ'])).toEqual({ 'tally.circ': COUNT });
  });

  test("an example's own faces are the default, a fork takes them, and taking one off holds", () => {
    const env = defaultEnvelope();
    const defaults = { 'digit.circ': DIGIT, 'count.circ': COUNT };
    expect(facesOf(env.moduleFaces, 'example:x', names(SOURCE), defaults)).toEqual(defaults);
    // The reader's own choice wins over the content's.
    setFace(env, 'example:x', 'count.circ', { face: 'number' }, true);
    expect(facesOf(env.moduleFaces, 'example:x', names(SOURCE), defaults)['count.circ']).toEqual({ face: 'number' });
    // Taking a content face off stores a marker, or the default would return.
    setFace(env, 'example:x', 'digit.circ', null, true);
    expect(env.moduleFaces[sourceImageKey('example:x', 'digit.circ')]).toEqual({ face: NO_FACE });
    expect(facesOf(env.moduleFaces, 'example:x', names(SOURCE), defaults)['digit.circ']).toBeUndefined();
    // A fork has the reader's choices and, elsewhere, the content's.
    copyFaces(env, 'example:y', 'scratch:f', names(SOURCE), defaults);
    expect(facesOf(env.moduleFaces, 'scratch:f', names(SOURCE))).toEqual(defaults);
    copyFaces(env, 'example:x', 'scratch:g', names(SOURCE), defaults);
    expect(facesOf(env.moduleFaces, 'scratch:g', names(SOURCE))).toEqual({ 'count.circ': { face: 'number' } });
    // With no default, removing is removing.
    setFace(env, 'scratch:g', 'count.circ', null);
    expect(sourceImageKey('scratch:g', 'count.circ') in env.moduleFaces).toBe(false);
  });
});

describe('binding', () => {
  const digit = { inputs: [{ name: 'seg', width: 7 }], outputs: [] };
  const count = { inputs: [{ name: 'q', width: 8 }], outputs: [] };

  test('a face that fits has no problem, with a port map where names differ', () => {
    expect(bindingProblem(DIGIT, digit)).toBeNull();
    expect(bindingProblem(COUNT, count)).toBeNull();
    // An output port binds as an input does.
    expect(bindingProblem({ face: 'number', ports: { value: 'q' } }, { inputs: [], outputs: [{ name: 'q', width: 8 }] })).toBeNull();
  });

  test("a face that cannot bind says why, in the renderer's words", () => {
    expect(bindingProblem({ face: 'number' }, count)).toBe('number: needs value[1..64]');
    expect(bindingProblem(DIGIT, count)).toBe('seven-segment: needs seg[7]');
    expect(bindingProblem({ face: 'seven-segment', ports: { seg: 'q' } }, count)).toBe('seven-segment: q is 8 bits wide, needs 7');
    expect(bindingProblem({ face: 'oscilloscope' }, count)).toBe('oscilloscope: this face is not known here');
  });

  test('the attachment carries the face, its map and its options; off and unknown attach nothing', () => {
    const a = attachmentOf(COUNT)!;
    expect(a.face.name).toBe('number');
    expect(a.ports).toEqual({ value: 'q' });
    expect(a.options).toEqual({ base: 'hex' });
    expect(attachmentOf({ ...COUNT, off: true })).toBeNull();
    expect(attachmentOf({ face: 'oscilloscope' })).toBeNull();
    expect(attachmentOf({ face: NO_FACE })).toBeNull();
    expect(attachmentOf(null)).toBeNull();
  });
});

describe('content faces for a live card', () => {
  test("a file's face is found by the name the root imports it under", () => {
    const source = joinFiles([
      { name: 'digit.circ', body: 'input[7] seg\nled[7] lit(in=seg)\n' },
      { name: 'main.circ', body: 'import seven "digit.circ"\nimport xor "<builtin>/xor.circ"\ninput[7] s\nseven d(seg=s)\n' },
    ]);
    expect(cardFaces(source, { 'digit.circ': DIGIT })).toEqual({ seven: DIGIT });
    expect(cardFaces(source, { 'other.circ': DIGIT })).toEqual({});
    expect(cardFaces(source, { 'digit.circ': { face: 'oscilloscope' } })).toEqual({});
    expect(cardFaces(source, undefined)).toEqual({});
    expect(cardFaces('input a\noutput q(in=a)\n', { 'digit.circ': DIGIT })).toEqual({});
  });
});

describe('the share link', () => {
  const faces = { 'digit.circ': DIGIT, 'count.circ': COUNT };

  test('the text is plain, sorted and minimal', () => {
    expect(encodeShareFaces(faces)).toBe('count.circ:number,value~q,base=hex;digit.circ:seven-segment');
    expect(encodeShareFaces({ 'm.circ': { face: 'dot-matrix', options: { columns: 5 }, off: true } })).toBe('m.circ:dot-matrix,columns=5,off');
    // A decimal readout bound to `q` says nothing of its base: decimal is the default.
    expect(encodeShareFaces({ 'output_register.circ': { face: 'number', ports: { value: 'q' }, options: { base: 'dec' } } }))
      .toBe('output_register.circ:number,value~q');
    expect(encodeShareFaces({})).toBe('');
    expect(encodeShareFaces(undefined)).toBe('');
    // A face this build does not know, and the taken-off marker, stay behind.
    expect(encodeShareFaces({ 'a.circ': { face: 'oscilloscope' }, 'b.circ': { face: NO_FACE } })).toBe('');
  });

  test('it round-trips, through a whole link too', async () => {
    const all = { ...faces, 'm.circ': { face: 'dot-matrix', options: { columns: 5 }, off: true as const }, 'odd name;,:.circ': DIGIT };
    expect(decodeShareFaces(encodeShareFaces(all))).toEqual(all);

    const link = await encodeShare(SOURCE, null, SHARE_CAP, undefined, undefined, encodeShareFaces(faces));
    expect(link.ok).toBe(true);
    if (!link.ok) return;
    expect(link.fragment.endsWith('&face=count.circ:number,value~q,base=hex;digit.circ:seven-segment')).toBe(true);
    expect(link.faceChars).toBe('count.circ:number,value~q,base=hex;digit.circ:seven-segment'.length);
    const intent = readHash(link.fragment);
    expect(decodeShareFaces(intent.face)).toEqual(faces);
    // The other keys are untouched by the new one.
    expect(intent.src?.payload).toBe(link.payload);
    expect(intent.unknown).toBeUndefined();
  });

  test('unknown faces, options and ports are ignored, and nothing throws', () => {
    expect(decodeShareFaces('a.circ:oscilloscope;digit.circ:seven-segment')).toEqual({ 'digit.circ': DIGIT });
    expect(decodeShareFaces('count.circ:number,base=octal,glow=1,value~q,nope~x,stray')).toEqual({ 'count.circ': { face: 'number', ports: { value: 'q' } } });
    expect(decodeShareFaces('m.circ:dot-matrix,columns=900')).toEqual({ 'm.circ': { face: 'dot-matrix' } });
    expect(decodeShareFaces('count.circ:number,value~not%20a%20name')).toEqual({ 'count.circ': { face: 'number' } });
    for (const junk of ['', ';;;', ':', 'nofile', ':number', 'a.circ:', '%E0%A4%A:number', ',,,', '\u0000', 'x'.repeat(5000)]) {
      expect(decodeShareFaces(junk)).toEqual({});
    }
    expect(decodeShareFaces(undefined)).toEqual({});
    // Tokens that say nothing leave the entry they are in.
    expect(decodeShareFaces('a.circ:number,~,=,~~,==')).toEqual({ 'a.circ': { face: 'number' } });
    // One bad entry does not cost the good one beside it.
    expect(decodeShareFaces(';;%E0%A4%A:number;digit.circ:seven-segment;:x')).toEqual({ 'digit.circ': DIGIT });
  });

  test('a file the project does not have is left for the page to skip', () => {
    // The codec cannot know the project; the page applies only its own files.
    const decoded = decodeShareFaces('gone.circ:seven-segment;digit.circ:seven-segment');
    const applied = Object.fromEntries(names(SOURCE).filter((f) => decoded[f]).map((f) => [f, decoded[f]]));
    expect(applied).toEqual({ 'digit.circ': DIGIT });
  });

  test('the faces count toward the one cap', async () => {
    const text = encodeShareFaces(faces);
    const bare = await encodeShare(SOURCE, null);
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    // A cap the source alone meets exactly: the faces push the link over it.
    const over = await encodeShare(SOURCE, null, bare.chars, undefined, undefined, text);
    expect(over).toEqual({ ok: false, reason: 'too-large', key: 'src0', chars: bare.chars + text.length, cap: bare.chars });
    const fits = await encodeShare(SOURCE, null, bare.chars + text.length, undefined, undefined, text);
    expect(fits.ok).toBe(true);
    expect(fits.ok && fits.chars).toBe(bare.chars + text.length);
  });

  test('a link with no faces is the link it always was', async () => {
    // The literal is the link this source made before faces existed.
    const before = '#src0=aW5wdXQgYQpub3Qgbihpbj1hKQpvdXRwdXQgb3V0KGluPW4ub3V0KQo';
    const source = 'input a\nnot n(in=a)\noutput out(in=n.out)\n';
    for (const faces of [undefined, '', encodeShareFaces({}), encodeShareFaces({ 'a.circ': { face: 'oscilloscope' } })]) {
      const link = await encodeShare(source, null, SHARE_CAP, undefined, undefined, faces);
      expect(link.ok && link.fragment).toBe(before);
      expect(link.ok && link.faceChars).toBe(0);
    }
    // With panels and no faces, likewise nothing is added.
    const withUi = await encodeShare(source, null, SHARE_CAP, undefined, { data: true });
    expect(withUi.ok && withUi.fragment).toBe(`${before}&ui=data`);
    expect(readHash(before).face).toBeUndefined();
  });
});
