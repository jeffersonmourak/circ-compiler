// The playground's side of chip faces: the "Chip faces" section, the options
// the Live canvas is built with, and the agent's read and write.
//
// The page hands this module what it needs through `ChipFacesDeps` and calls
// four things back: `canvasOptions()` when it builds a canvas, `attach()` once
// the canvas exists, `refresh()` when the project, its files or its analysis
// change, and `status()` / `setForAgent()` from the agent tools. Everything
// else is here, so the page's own markup and script stay as they were.
//
// The section is plain on purpose: native controls, no styles of its own
// beyond the layout set inline below.

import type { AgentError, AgentErrorCode, DomainResult, ModuleFaceStatus, ModuleFacesStatus, SetModuleFaceInput, SetModuleFaceResult } from './playground-contract.ts';
import { PLAYGROUND_DIR } from '../utils/split-files.ts';
import { iconMarkup } from './icons.ts';
import {
  FACE_CHOICES, attachmentOf, bindingProblem, encodeShareFaces, faceChoice, facesOf, normalizeFaceEntry, normalizeOption, setFace,
  type FaceEntry, type FacesDraft, type ModuleFaces, type ModulePorts,
} from '../utils/module-faces.ts';
import type { FaceAttachment } from 'circ-renderer/faces';

/** The slice of an analysis this needs: each file's declared pins. */
export interface PortsSource {
  files: readonly { file_id: number; path: string }[];
  symbols: readonly { file_id: number; name: string; kind: string; width?: number }[];
}

/** The part of the renderer's canvas this drives. */
export interface FaceCanvas {
  rebuildLayout(): void;
  faces(): { id: number; file: number; state: 'shown' | 'hidden' | 'problem'; problem: string | null }[];
  setFaceShown(id: number, shown: boolean): boolean;
}

export interface ChipFacesDeps {
  /** The section's own element; null on a page without one. */
  root: HTMLElement | null;
  projectId(): string | null;
  /** The active project's file names, in tab order. */
  files(): readonly string[];
  /** The file the project is built from. It is never a chip. */
  entryFile(): string;
  analysis(): PortsSource | null;
  /** The current artifact's files, by the index its topology names them. */
  artifactFiles(): ReadonlyMap<number, string> | null;
  faces(): ModuleFaces;
  update(mutate: (draft: FacesDraft) => void): void;
  nextRevision(): string;
  /** The faces a project's content gives its files (an example's), if any. */
  defaults?(project: string | null): Record<string, FaceEntry> | undefined;
  /** The visible target, for the agent's preconditions. */
  target(): { projectId: string; targetEpoch: string } | null;
}

/** `/playground/digit.circ` → `digit.circ`; null outside the project. */
export function projectFileOf(path: string | undefined): string | null {
  const prefix = `${PLAYGROUND_DIR}/`;
  return path && path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** A module file's declared pins, or null when the analysis has no such file. */
export function modulePortsOf(source: PortsSource | null, file: string): ModulePorts | null {
  const id = source?.files.find((f) => projectFileOf(f.path) === file)?.file_id;
  if (source === null || id === undefined) return null;
  const pins = (kind: string) => source.symbols
    .filter((s) => s.file_id === id && s.kind === kind)
    .map((s) => ({ name: s.name, width: typeof s.width === 'number' && s.width > 0 ? s.width : 1 }));
  return { inputs: pins('input'), outputs: pins('output') };
}

const agentError = (code: AgentErrorCode, message: string): { ok: false; error: AgentError } => ({ ok: false, error: { code, message, retryable: false } });

export class ChipFaces {
  private revision: string;
  private canvas: FaceCanvas | null = null;
  private afterLayout: ((fromChip: boolean) => void) | null = null;
  private painted = '';

  constructor(private readonly deps: ChipFacesDeps) {
    this.revision = deps.nextRevision();
    deps.root?.addEventListener('change', (event) => this.onChange(event));
  }

  // ------------------------------------------------------------ reading

  private entry(file: string): FaceEntry | null {
    const project = this.deps.projectId();
    return facesOf(this.deps.faces(), project, [file], this.deps.defaults?.(project))[file] ?? null;
  }

  /** Every file that can be a chip: all but the one the project is built from. */
  private moduleFiles(): string[] {
    const entry = this.deps.entryFile();
    return this.deps.files().filter((file) => file !== entry);
  }

  private problemOf(file: string, entry: FaceEntry): string | null {
    const ports = modulePortsOf(this.deps.analysis(), file);
    // Unanalysed, there is nothing to hold the face against.
    return ports ? bindingProblem(entry, ports) : faceChoice(entry.face) ? null : `${entry.face}: this face is not known here`;
  }

  /** The active project's faces as the agent reads them. */
  status(): ModuleFacesStatus {
    const modules: ModuleFaceStatus[] = [];
    for (const file of this.moduleFiles()) {
      const entry = this.entry(file);
      if (!entry) continue;
      const problem = this.problemOf(file, entry);
      modules.push({
        file, face: entry.face, ports: entry.ports ?? {}, options: entry.options ?? {}, shown: !entry.off,
        state: problem !== null ? 'problem' : entry.off ? 'hidden' : 'shown', problem,
      });
    }
    return { revision: this.revision, available: FACE_CHOICES.map((c) => c.name), modules };
  }

  /** The active project's faces as a share link carries them. */
  shareText(): string {
    const project = this.deps.projectId();
    return encodeShareFaces(facesOf(this.deps.faces(), project, this.deps.files(), this.deps.defaults?.(project)));
  }

  // ------------------------------------------------------------ the canvas

  /** Spread into the Live canvas's options. */
  canvasOptions(): { faces: (chip: { file: number }) => FaceAttachment | undefined; onFaceToggle: (chip: { file: number }, shown: boolean) => void } {
    return {
      // A face that is switched off is still attached: the canvas hides it,
      // so a double-click on the chip can bring it back.
      faces: (chip) => {
        const file = this.fileOfChip(chip.file);
        const entry = file === null ? null : this.entry(file);
        return attachmentOf(entry ? { ...entry, off: undefined } : null) ?? undefined;
      },
      onFaceToggle: (chip, shown) => {
        const file = this.fileOfChip(chip.file);
        const entry = file === null ? null : this.entry(file);
        if (file === null || !entry) return;
        this.write(file, { ...entry, off: shown ? undefined : true }, true);
      },
    };
  }

  /**
   * The Live canvas, once built, and what the page redoes after a relayout.
   * `fromChip` is true when the reader double-clicked a chip: they are
   * looking at it, so the page keeps their view. Any other change may move
   * or resize chips the reader is not looking at, and the page fits the
   * circuit again so that none is left off the canvas.
   */
  attach(canvas: FaceCanvas | null, afterLayout: ((fromChip: boolean) => void) | null = null): void {
    this.canvas = canvas;
    this.afterLayout = afterLayout;
    if (canvas && this.syncShown(canvas)) afterLayout?.(false);
  }

  private fileOfChip(index: number): string | null {
    return projectFileOf(this.deps.artifactFiles()?.get(index));
  }

  /** Make every chip's face shown or hidden as its file's entry says. The
   *  canvas keeps that per chip; the site keeps it per module file. */
  private syncShown(canvas: FaceCanvas): boolean {
    let changed = false;
    // Each change relays the circuit out and renumbers nothing it has not
    // moved, but ask again after each to be sure; the bound is the chips.
    for (let guard = canvas.faces().length; guard >= 0; guard -= 1) {
      const next = canvas.faces().find((f) => {
        if (f.state === 'problem') return false;
        const file = this.fileOfChip(f.file);
        const entry = file === null ? null : this.entry(file);
        return entry !== null && (f.state === 'shown') === Boolean(entry.off);
      });
      if (!next) break;
      const file = this.fileOfChip(next.file)!;
      if (!canvas.setFaceShown(next.id, !this.entry(file)!.off)) break;
      changed = true;
    }
    return changed;
  }

  // ------------------------------------------------------------ writing

  /** Set, replace or remove one file's face, and show the result everywhere. */
  private write(file: string, entry: FaceEntry | null, fromChip = false): void {
    const project = this.deps.projectId();
    const hasDefault = this.deps.defaults?.(project)?.[file] !== undefined;
    this.deps.update((draft) => setFace(draft, project, file, entry, hasDefault));
    this.revision = this.deps.nextRevision();
    if (this.canvas) {
      this.canvas.rebuildLayout();
      this.syncShown(this.canvas);
      this.afterLayout?.(fromChip);
    }
    this.refresh();
  }

  setForAgent(input: SetModuleFaceInput): DomainResult<SetModuleFaceResult> {
    const target = this.deps.target();
    if (!target || target.projectId !== input.projectId || target.targetEpoch !== input.expectedTargetEpoch) return agentError('TARGET_CONFLICT', 'The visible target changed; reread status.');
    if (input.expectedFacesRevision !== this.revision) return agentError('FACE_CONFLICT', 'Chip faces changed; reread status.');
    if (typeof input.file !== 'string' || !this.deps.files().includes(input.file)) return agentError('INVALID_ARGUMENT', 'file is not a file of the project.');
    if (input.file === this.deps.entryFile()) return agentError('INVALID_ARGUMENT', 'The entry file is never drawn as a chip, so it takes no face.');
    let entry: FaceEntry | null = null;
    if (input.face !== null) {
      if (typeof input.face !== 'string' || !faceChoice(input.face)) return agentError('INVALID_ARGUMENT', `face must be null or one of: ${FACE_CHOICES.map((c) => c.name).join(', ')}.`);
      const choice = faceChoice(input.face)!;
      const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
      const ports = input.ports ?? {};
      const options = input.options ?? {};
      if (!isObject(ports) || !isObject(options) || (input.shown !== undefined && typeof input.shown !== 'boolean')) return agentError('INVALID_ARGUMENT', 'ports and options must be objects, and shown a boolean.');
      // A link or a stored envelope is forgiven what the face does not read.
      // An agent is told.
      for (const [port, to] of Object.entries(ports)) {
        if (!choice.face.ports.some((p) => p.name === port) || typeof to !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(to)) {
          return agentError('INVALID_ARGUMENT', `ports maps this face's ports (${choice.face.ports.map((p) => p.name).join(', ')}) to module port names; '${port}' does not.`);
        }
      }
      for (const [key, value] of Object.entries(options)) {
        const spec = choice.options.find((o) => o.key === key);
        const isDefault = spec?.kind === 'choice' && value === spec.values![0];
        if (!spec || (!isDefault && normalizeOption(spec, value) === null)) return agentError('INVALID_ARGUMENT', `options.${key} is not an option of ${input.face}, or its value is out of range.`);
      }
      entry = normalizeFaceEntry({ face: input.face, ports, options, off: input.shown === false ? true : undefined });
    }
    const before = JSON.stringify(this.entry(input.file));
    if (before === JSON.stringify(entry)) return agentError('FACE_CONFLICT', 'The requested face is already current.');
    this.write(input.file, entry);
    const module = this.status().modules.find((m) => m.file === input.file) ?? null;
    return { ok: true, value: { facesRevision: this.revision, owner: { projectId: input.projectId, file: input.file }, module } };
  }

  // ------------------------------------------------------------ the section

  /** Repaint the section when what it shows has changed. */
  refresh(): void {
    const root = this.deps.root;
    if (!root) return;
    const files = this.moduleFiles();
    const rows = files.map((file) => {
      const entry = this.entry(file);
      const ports = modulePortsOf(this.deps.analysis(), file);
      return { file, entry, ports, problem: entry ? this.problemOf(file, entry) : null };
    });
    const signature = JSON.stringify([this.deps.projectId(), rows]);
    if (signature === this.painted) return;
    this.painted = signature;

    const body = root.querySelector<HTMLElement>('[data-faces-body]') ?? root.appendChild(document.createElement('div'));
    body.dataset.facesBody = '';
    body.className = 'pg-faces-body';
    body.replaceChildren();

    if (rows.length === 0) {
      body.appendChild(hint('This project has one file. A face goes on a module: a file that another file imports.'));
      return;
    }
    for (const row of rows) body.appendChild(this.rowFor(row));
    body.appendChild(hint('Double-click a chip on the Live canvas to switch its face off and on.'));
  }

  private rowFor(row: { file: string; entry: FaceEntry | null; ports: ModulePorts | null; problem: string | null }): HTMLElement {
    const { file, entry } = row;
    const el = document.createElement('div');
    el.className = 'pg-face';
    el.dataset.faceFile = file;

    const head = document.createElement('div');
    head.className = 'pg-face-head';
    const name = document.createElement('code');
    name.textContent = file;
    head.appendChild(name);
    el.appendChild(head);

    const pick = document.createElement('select');
    pick.className = 'pg-field';
    pick.dataset.faceField = 'face';
    pick.setAttribute('aria-label', `Face for ${file}`);
    pick.appendChild(option('No face', ''));
    for (const c of FACE_CHOICES) pick.appendChild(option(c.label, c.name));
    // A face a later build knows: keep it selectable, so it is not lost.
    if (entry && !faceChoice(entry.face)) pick.appendChild(option(entry.face, entry.face));
    pick.value = entry?.face ?? '';
    el.appendChild(selectBox(pick));

    const choice = entry ? faceChoice(entry.face) : null;
    if (entry && choice) {
      const shown = document.createElement('input');
      shown.type = 'checkbox';
      shown.className = 'pg-check';
      shown.checked = !entry.off;
      shown.dataset.faceField = 'shown';
      shown.setAttribute('aria-label', `Show the face of ${file}`);
      const show = labelled('Show', shown, true);
      show.className = 'pg-face-show';
      head.appendChild(show);

      const known = [...(row.ports?.inputs ?? []), ...(row.ports?.outputs ?? [])];
      for (const spec of choice.face.ports) {
        const current = entry.ports?.[spec.name] ?? '';
        const input = document.createElement('select');
        input.className = 'pg-field';
        input.appendChild(option(spec.optional ? 'none' : 'choose…', ''));
        for (const p of known) input.appendChild(option(`${p.name}[${p.width}]`, p.name));
        // A port the analysis no longer lists stays selectable, so it is not lost.
        if (current !== '' && !known.some((p) => p.name === current)) input.appendChild(option(current, current));
        input.value = current;
        input.dataset.faceField = 'port';
        input.dataset.facePort = spec.name;
        if (current === '' && !spec.optional) input.setAttribute('aria-invalid', 'true');
        const line = labelled(`${spec.name}${spec.optional ? ' (optional)' : ''} reads`, selectBox(input));
        line.className = 'pg-face-line';
        el.appendChild(line);
      }
      for (const spec of choice.options) {
        const line = document.createElement('div');
        line.className = 'pg-face-line';
        const text = document.createElement('span');
        text.textContent = spec.label;
        line.appendChild(text);
        if (spec.kind === 'choice') {
          // A few named values: a segmented control, one radio a value.
          const value = String(entry.options?.[spec.key] ?? spec.values![0]);
          const group = document.createElement('span');
          group.className = 'pg-seg pg-seg-small';
          group.setAttribute('role', 'radiogroup');
          group.setAttribute('aria-label', `${spec.label} of ${file}`);
          for (const v of spec.values!) {
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = `pg-face-${file}-${spec.key}`;
            radio.value = v;
            radio.checked = v === value;
            radio.setAttribute('aria-label', v);
            radio.dataset.faceField = 'option';
            radio.dataset.faceOption = spec.key;
            const item = document.createElement('label');
            const word = document.createElement('span');
            word.textContent = v;
            item.append(radio, word);
            group.appendChild(item);
          }
          line.appendChild(group);
        } else {
          const control = document.createElement('input');
          control.type = 'number';
          control.className = 'pg-field pg-field-number';
          control.min = String(spec.min);
          control.max = String(spec.max);
          control.placeholder = 'auto';
          control.value = entry.options?.[spec.key] === undefined ? '' : String(entry.options[spec.key]);
          control.setAttribute('aria-label', `${spec.label} of ${file}`);
          control.dataset.faceField = 'option';
          control.dataset.faceOption = spec.key;
          line.appendChild(control);
        }
        el.appendChild(line);
      }
    }
    if (row.problem !== null) {
      const problem = document.createElement('p');
      problem.className = 'pg-face-problem';
      problem.dataset.faceProblem = '';
      problem.setAttribute('role', 'status');
      problem.innerHTML = iconMarkup('warning');
      const text = document.createElement('span');
      // "needs value[1..64]" names the face's port: say what to do about it.
      const needs = /needs (\w+)\[/.exec(row.problem);
      text.textContent = `Cannot draw: ${row.problem}${needs ? `. Map ${needs[1]} to a port.` : ''}`;
      problem.appendChild(text);
      el.appendChild(problem);
    }
    return el;
  }

  /** Any control in a row changed: read the whole row back as one entry. */
  private onChange(event: Event): void {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-face-file]');
    if (!row) return;
    const file = row.dataset.faceFile!;
    const face = row.querySelector<HTMLSelectElement>('[data-face-field="face"]')!.value;
    if (face === '') return this.write(file, null);
    const previous = this.entry(file);
    // A different face reads different ports: its maps and options start over.
    if (!previous || previous.face !== face) return this.write(file, normalizeFaceEntry({ face }));
    const ports: Record<string, string> = {};
    for (const input of row.querySelectorAll<HTMLSelectElement>('[data-face-field="port"]')) ports[input.dataset.facePort!] = input.value.trim();
    const options: Record<string, string> = {};
    for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-face-field="option"]')) {
      // A segmented control is one radio a value: only the chosen one speaks.
      if (control.type === 'radio' && !(control as HTMLInputElement).checked) continue;
      options[control.dataset.faceOption!] = control.value;
    }
    const shown = row.querySelector<HTMLInputElement>('[data-face-field="shown"]');
    this.write(file, normalizeFaceEntry({ face, ports, options, off: shown && !shown.checked ? true : undefined }));
  }
}

/** `new Option` by hand: not every DOM a test runs this in has the constructor. */
function option(text: string, value: string): HTMLOptionElement {
  const el = document.createElement('option');
  el.textContent = text;
  el.value = value;
  return el;
}

/** A select in the box that draws its chevron. */
function selectBox(select: HTMLSelectElement): HTMLElement {
  const box = document.createElement('span');
  box.className = 'pg-select';
  box.appendChild(select);
  return box;
}

function hint(text: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'pg-settings-hint';
  el.textContent = text;
  return el;
}

function labelled(text: string, control: HTMLElement, after = false): HTMLLabelElement {
  const label = document.createElement('label');
  if (after) label.append(control, text);
  else label.append(text, control);
  return label;
}
