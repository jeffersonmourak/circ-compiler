// Chip faces as the site keeps them: which face a module file wears, by
// project and file, beside the kept memory images.
//
// Everything here is plain data: the stored shape and its normalising, the
// helpers that carry an attachment through a duplicate, a rename and a delete,
// the binding of an entry to a module's ports, and the `&face=` text a share
// link carries. No DOM, no storage, no canvas.

import { bindFace, builtinFaces, type Face, type FaceAttachment } from 'circ-renderer/faces';
import { sourceImageKey } from './source-images.ts';
import { rootOf, splitFiles } from './split-files.ts';

/** One module file's face. `ports` maps a face port to a module port of
 *  another name; `off` keeps the attachment and draws the plain box. */
export interface FaceEntry {
  face: string;
  ports?: Record<string, string>;
  options?: Record<string, string | number>;
  off?: true;
}

/** Keyed as kept images are: `sourceImageKey(project, file)`. */
export type ModuleFaces = Record<string, FaceEntry>;

/** The part of the store's draft the helpers below write. */
export interface FacesDraft { moduleFaces: ModuleFaces }

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FACE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** What a face's option may hold. An option with no entry here is unknown. */
export interface FaceOptionSpec {
  key: string;
  label: string;
  kind: 'choice' | 'integer';
  /** `choice`: the values, the first being the default. */
  values?: readonly string[];
  /** `integer`: the range. No default: absent, the face chooses. */
  min?: number;
  max?: number;
}

export interface FaceChoice {
  name: string;
  label: string;
  face: Face;
  options: readonly FaceOptionSpec[];
}

/** The ready-made faces, in the order the section offers them. */
export const FACE_CHOICES: readonly FaceChoice[] = [
  { name: 'seven-segment', label: 'Seven-segment digit', face: builtinFaces['seven-segment'], options: [] },
  {
    name: 'number', label: 'Number readout', face: builtinFaces.number,
    options: [{ key: 'base', label: 'Base', kind: 'choice', values: ['dec', 'hex', 'bin'] }],
  },
  {
    name: 'dot-matrix', label: 'Dot matrix', face: builtinFaces['dot-matrix'],
    options: [{ key: 'columns', label: 'Columns', kind: 'integer', min: 1, max: 64 }],
  },
];

export const faceChoice = (name: string): FaceChoice | null => FACE_CHOICES.find((c) => c.name === name) ?? null;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One option value as its face accepts it, or null. A choice's default is
 *  null too: an entry never stores what the face would do anyway. */
export function normalizeOption(spec: FaceOptionSpec, value: unknown): string | number | null {
  if (spec.kind === 'choice') {
    const text = typeof value === 'string' ? value : '';
    return spec.values!.includes(text) && text !== spec.values![0] ? text : null;
  }
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,4}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= spec.min! && n <= spec.max! ? n : null;
}

/**
 * An entry reduced to what its face reads: ports the face has, mapped to a
 * name that is not the face's own; options the face knows, at values it
 * accepts. Null for anything that is not an entry. A face this build does not
 * know keeps its name and nothing else, so a later build's attachment
 * survives a round trip through this one.
 */
export function normalizeFaceEntry(raw: unknown): FaceEntry | null {
  if (!isObject(raw) || typeof raw.face !== 'string' || !FACE_NAME.test(raw.face)) return null;
  const entry: FaceEntry = { face: raw.face };
  const choice = faceChoice(raw.face);
  if (choice) {
    const ports: Record<string, string> = {};
    if (isObject(raw.ports)) {
      for (const spec of choice.face.ports) {
        const to = raw.ports[spec.name];
        if (typeof to === 'string' && NAME.test(to) && to !== spec.name) ports[spec.name] = to;
      }
    }
    if (Object.keys(ports).length > 0) entry.ports = ports;
    const options: Record<string, string | number> = {};
    if (isObject(raw.options)) {
      for (const spec of choice.options) {
        const value = normalizeOption(spec, raw.options[spec.key]);
        if (value !== null) options[spec.key] = value;
      }
    }
    if (Object.keys(options).length > 0) entry.options = options;
  }
  if (raw.off === true) entry.off = true;
  return entry;
}

/** Never throws; anything that is not an entry is dropped. */
export function normalizeModuleFaces(raw: unknown): ModuleFaces {
  if (!isObject(raw)) return {};
  const out: ModuleFaces = {};
  for (const [key, value] of Object.entries(raw)) {
    const entry = normalizeFaceEntry(value);
    if (entry) out[key] = entry;
  }
  return out;
}

// ------------------------------------------------- following a project

/**
 * A duplicate or a fork: the new project wears what the old one wore.
 * `defaults` are the faces the old project's content gave it (an example's),
 * which a fork takes as its own where the reader had not chosen otherwise.
 */
export function copyFaces(draft: FacesDraft, from: string | null, to: string | null, files: Iterable<string>, defaults?: Record<string, FaceEntry>): void {
  for (const file of files) {
    const entry = draft.moduleFaces[sourceImageKey(from, file)] ?? defaults?.[file];
    if (entry && entry.face !== NO_FACE) draft.moduleFaces[sourceImageKey(to, file)] = structuredClone(entry);
  }
}

/** A renamed file keeps its face. */
export function moveFace(draft: FacesDraft, project: string | null, from: string, to: string): void {
  const old = sourceImageKey(project, from);
  const entry = draft.moduleFaces[old];
  if (entry) draft.moduleFaces[sourceImageKey(project, to)] = entry;
  delete draft.moduleFaces[old];
}

/** Deleted files, or a deleted project's files, take their faces with them. */
export function dropFaces(draft: FacesDraft, project: string | null, files: Iterable<string>): void {
  for (const file of files) delete draft.moduleFaces[sourceImageKey(project, file)];
}

/**
 * Stored in place of an entry where the reader took off a face the project's
 * content gave the file. Removing the entry would bring the content's face
 * back.
 */
export const NO_FACE = 'none';

/** Set, replace or remove one file's face. */
export function setFace(draft: FacesDraft, project: string | null, file: string, entry: FaceEntry | null, hasDefault = false): void {
  const key = sourceImageKey(project, file);
  if (entry) draft.moduleFaces[key] = entry;
  else if (hasDefault) draft.moduleFaces[key] = { face: NO_FACE };
  else delete draft.moduleFaces[key];
}

/** One project's faces, by file name: the reader's own, else the content's. */
export function facesOf(faces: ModuleFaces, project: string | null, files: Iterable<string>, defaults?: Record<string, FaceEntry>): Record<string, FaceEntry> {
  const out: Record<string, FaceEntry> = {};
  for (const file of files) {
    const entry = faces[sourceImageKey(project, file)] ?? defaults?.[file];
    if (entry && entry.face !== NO_FACE) out[file] = entry;
  }
  return out;
}

// ------------------------------------------------------------- binding

export interface ModulePorts {
  inputs: { name: string; width: number }[];
  outputs: { name: string; width: number }[];
}

/** What the renderer attaches, or null for a face this build does not know
 *  or one that is switched off. */
export function attachmentOf(entry: FaceEntry | null | undefined): FaceAttachment | null {
  if (!entry || entry.off) return null;
  const choice = faceChoice(entry.face);
  if (!choice) return null;
  return { face: choice.face, ...(entry.ports ? { ports: entry.ports } : {}), ...(entry.options ? { options: entry.options } : {}) };
}

/** Why an entry cannot draw on a module with these ports, or null when it
 *  can. The text is the renderer's own, the one written under the chip. */
export function bindingProblem(entry: FaceEntry, ports: ModulePorts): string | null {
  const choice = faceChoice(entry.face);
  if (!choice) return `${entry.face}: this face is not known here`;
  const bound = bindFace({ face: choice.face, ...(entry.ports ? { ports: entry.ports } : {}) }, ports);
  return bound.ok ? null : bound.problem;
}

// ------------------------------------------------------- the share link

/**
 * A project's faces as a link carries them, in plain text:
 *
 *     face=<file>:<face>[,<token>…][;<file>:<face>…]
 *
 * A token is `off`, a port mapping `<face port>~<module port>`, or an option
 * `<key>=<value>`. Files are sorted, as are the tokens, so one project makes
 * one link. `''` for a project with no faces, which leaves its link the link
 * it always was. A face this build does not know is left out.
 */
export function encodeShareFaces(faces: Record<string, FaceEntry> | undefined): string {
  if (!faces) return '';
  const parts: string[] = [];
  for (const file of Object.keys(faces).sort()) {
    const entry = normalizeFaceEntry(faces[file]);
    if (!entry || !faceChoice(entry.face)) continue;
    const tokens = [`${encodeURIComponent(file)}:${entry.face}`];
    for (const port of Object.keys(entry.ports ?? {}).sort()) tokens.push(`${port}~${entry.ports![port]}`);
    for (const key of Object.keys(entry.options ?? {}).sort()) tokens.push(`${key}=${entry.options![key]}`);
    if (entry.off) tokens.push('off');
    parts.push(tokens.join(','));
  }
  return parts.join(';');
}

/**
 * The faces a `face` value names, by file. An entry with an unknown face, or
 * one that does not read as an entry, is dropped on its own; so is an unknown
 * or malformed token inside an entry that is otherwise sound. The worst a
 * stranger's value can do is nothing. Never throws.
 */
export function decodeShareFaces(value: string | undefined): Record<string, FaceEntry> {
  const out: Record<string, FaceEntry> = {};
  if (!value) return out;
  for (const part of value.split(';')) {
    const [head, ...tokens] = part.split(',');
    const colon = head.lastIndexOf(':');
    if (colon <= 0) continue;
    let file: string;
    try {
      file = decodeURIComponent(head.slice(0, colon));
    } catch {
      continue;
    }
    const choice = faceChoice(head.slice(colon + 1));
    if (!choice || file === '') continue;
    const raw: { face: string; ports: Record<string, string>; options: Record<string, string>; off?: true } = { face: choice.name, ports: {}, options: {} };
    for (const token of tokens) {
      if (token === 'off') raw.off = true;
      else if (token.includes('~')) {
        const [port, to] = token.split('~');
        raw.ports[port] = to ?? '';
      } else if (token.includes('=')) {
        const eq = token.indexOf('=');
        raw.options[token.slice(0, eq)] = token.slice(eq + 1);
      }
    }
    const entry = normalizeFaceEntry(raw);
    if (entry) out[file] = entry;
  }
  return out;
}

// ------------------------------------------------------- content faces

/**
 * A content file's faces for a docs live card, by the name each module is
 * imported under.
 *
 * Content names a face by file, as the playground does. A card has only the
 * compiled artifact, whose chips name the module they were imported as, so
 * the root file's `import <name> "<file>"` lines make the join here, when
 * the page is built.
 */
export function cardFaces(source: string, faces: Record<string, FaceEntry> | undefined): Record<string, FaceEntry> {
  const out: Record<string, FaceEntry> = {};
  if (!faces) return out;
  const root = rootOf(splitFiles(source));
  for (const m of root.body.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_]*)\s+"([^"]+)"/gm)) {
    const entry = normalizeFaceEntry(faces[m[2]]);
    if (entry && faceChoice(entry.face)) out[m[1]] = entry;
  }
  return out;
}
