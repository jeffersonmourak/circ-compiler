// The checkpoint behind the embedded agent's Keep and Revert.
//
// An agent turn applies its changes to the live project, so the reader sees
// them compile and run. What makes that safe is that everything the agent's
// tools can change in the stored workspace is copied before the first change
// and can be put back whole:
//
//   scratch       file edits, creations, renames and deletions (a project is
//                 one marker text), a project the agent created, the scratch
//                 copy made when it edits an example, and a project evicted
//                 to make room for either
//   activeId      which project is open
//   activeFile    which file is its entry
//   sourceImages  memory preloads
//   moduleFaces   chip faces
//
// A checkpoint belongs to the project its chat is about. It opens at the first
// message after the last Keep or Revert and stays open across later messages,
// so Revert returns to the state the reader last accepted, not to the previous
// message. It covers that project and whatever else the agent's own tool
// calls touched: a project it created, one evicted to make room. Every other
// project is the reader's, and neither Keep nor Revert looks at it.
//
// The reader is not locked out while a turn runs. Their own edits are noticed
// instead (`userChanged`), because a revert would discard them along with the
// agent's, and the panel must say so before it does.
import type { PlaygroundEnvelope } from '../../utils/playground-store.ts';

export type Checkpointed = Pick<PlaygroundEnvelope, 'scratch' | 'activeId' | 'activeFile' | 'sourceImages' | 'moduleFaces'>;

const FIELDS = ['scratch', 'activeId', 'activeFile', 'sourceImages', 'moduleFaces'] as const;

/** A deep copy of the checkpointed part of an envelope. */
export function snapshot(envelope: Checkpointed): Checkpointed {
  return structuredClone({
    scratch: envelope.scratch,
    activeId: envelope.activeId,
    activeFile: envelope.activeFile,
    sourceImages: envelope.sourceImages,
    moduleFaces: envelope.moduleFaces,
  });
}

/** Key order is not state: two envelopes that hold the same things are the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as object).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
  return out;
}

/** `updatedAt` is a clock reading, not content: touching a project without
 *  changing it must not read as a change. */
function content(state: Checkpointed): unknown {
  // Field by field: a live envelope carries more than the checkpointed part.
  return canonical({
    scratch: state.scratch.map(({ updatedAt: _updatedAt, ...project }) => project),
    activeId: state.activeId,
    activeFile: state.activeFile,
    sourceImages: state.sourceImages,
    moduleFaces: state.moduleFaces,
  });
}

export function sameState(a: Checkpointed, b: Checkpointed): boolean {
  return JSON.stringify(content(a)) === JSON.stringify(content(b));
}

/** Put a checkpoint back into a store draft. Every other field of the
 *  envelope (layout, settings, open panels) is the reader's and is left alone. */
export function restoreInto(draft: Checkpointed, checkpoint: Checkpointed): void {
  const copy = snapshot(checkpoint);
  for (const field of FIELDS) (draft as Record<string, unknown>)[field] = copy[field];
}

export interface CheckpointSummary {
  /** Scratch projects that exist now and did not before. */
  projectsAdded: string[];
  /** Scratch projects that existed before and do not now (evicted to make room). */
  projectsRemoved: string[];
  /** Scratch projects whose source or name differs. */
  projectsChanged: string[];
  projectSwitched: boolean;
  entryChanged: boolean;
  preloadsChanged: boolean;
  facesChanged: boolean;
}

/** What a revert would undo, for the panel to list. Names, not ids. */
export function summarize(before: Checkpointed, now: Checkpointed): CheckpointSummary {
  const old = new Map(before.scratch.map((project) => [project.id, project]));
  const current = new Map(now.scratch.map((project) => [project.id, project]));
  const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  return {
    projectsAdded: now.scratch.filter((project) => !old.has(project.id)).map((project) => project.name),
    projectsRemoved: before.scratch.filter((project) => !current.has(project.id)).map((project) => project.name),
    projectsChanged: now.scratch.filter((project) => { const was = old.get(project.id); return was !== undefined && (was.source !== project.source || was.name !== project.name); }).map((project) => project.name),
    projectSwitched: before.activeId !== now.activeId,
    entryChanged: before.activeId === now.activeId && before.activeFile !== now.activeFile,
    preloadsChanged: !same(before.sourceImages, now.sourceImages),
    facesChanged: !same(before.moduleFaces, now.moduleFaces),
  };
}

export function summaryIsEmpty(summary: CheckpointSummary): boolean {
  return summary.projectsAdded.length === 0 && summary.projectsRemoved.length === 0 && summary.projectsChanged.length === 0
    && !summary.projectSwitched && !summary.entryChanged && !summary.preloadsChanged && !summary.facesChanged;
}

/** The project a preload or a face is keyed to (`sourceImageKey`), or undefined for a key of another shape. */
function projectOfKey(key: string): string | null | undefined {
  try { const parsed: unknown = JSON.parse(key); return Array.isArray(parsed) && (typeof parsed[0] === 'string' || parsed[0] === null) ? parsed[0] : undefined; } catch { return undefined; }
}

/**
 * `base` with the named projects taken from `from`: their sources, their
 * preloads and their faces. A named project that `from` does not hold is
 * removed. `places` says where in the list a project taken from `from` goes;
 * one without a place goes first, as a new project does. With `takeActive`,
 * which project is open and its entry file come from `from` too.
 */
export function overlay(base: Checkpointed, from: Checkpointed, owned: ReadonlySet<string>, options: { takeActive: boolean; places?: ReadonlyMap<string, number> }): Checkpointed {
  const result = snapshot(base);
  const taken = snapshot(from);
  result.scratch = result.scratch.filter((project) => !owned.has(project.id));
  const place = (id: string) => options.places?.get(id) ?? -1;
  for (const project of taken.scratch.filter((candidate) => owned.has(candidate.id)).sort((a, b) => place(a.id) - place(b.id))) {
    result.scratch.splice(Math.max(0, Math.min(result.scratch.length, place(project.id))), 0, project);
  }
  for (const field of ['sourceImages', 'moduleFaces'] as const) {
    const mine = (key: string) => { const project = projectOfKey(key); return typeof project === 'string' && owned.has(project); };
    const kept = Object.entries(result[field]).filter(([key]) => !mine(key));
    const brought = Object.entries(taken[field]).filter(([key]) => mine(key));
    (result as Record<string, unknown>)[field] = Object.fromEntries([...kept, ...brought]);
  }
  if (options.takeActive) { result.activeId = taken.activeId; result.activeFile = taken.activeFile; }
  return result;
}

/** A checkpoint as it is stored with its chat, so Revert still works after a reload. */
export interface StoredCheckpoint {
  before: Checkpointed;
  agentLeft: Checkpointed;
  owned: string[];
  places: [string, number][];
  userEdited: boolean;
}

const EMPTY: Checkpointed = { scratch: [], activeId: null, activeFile: null, sourceImages: {}, moduleFaces: {} };

/**
 * The open checkpoint of one chat, which is the chat of one project.
 *
 * The loop calls `beginTurn` when a message is sent, `beforeTool` and
 * `afterTool` around every tool call, and the panel calls `keep` or `revert`.
 * `read` returns the live envelope; nothing here writes to it.
 *
 * What it holds of the past is only what it owns: the project that was open
 * when it opened, and any project a tool call of the agent's changed, created
 * or removed, each as it was before the agent first touched it.
 */
export class CheckpointLog {
  /** The owned projects as they were before the agent touched them. */
  private before: Checkpointed | null = null;
  /** The owned projects as the agent last left them. A difference from the
   *  live state is, by elimination, the reader's doing. */
  private agentLeft: Checkpointed | null = null;
  private owned = new Set<string>();
  /** Where each owned project stood in the list, so a revert puts it back there. */
  private places = new Map<string, number>();
  private userEdited = false;
  /** A tool call of the agent's changed something since the checkpoint opened. */
  private touched = false;
  private toolRunning = false;
  /** The whole workspace as it was when a tool call began, or failing that when the checkpoint last looked:
   *  what a tool call changed is found by comparing with it. Never stored. */
  private preTool: Checkpointed | null = null;
  private seen: Checkpointed | null = null;

  constructor(private readonly read: () => Checkpointed) {}

  /** The owned part of a state, and which project is open when that is one of them. */
  private part(state: Checkpointed): Checkpointed {
    return overlay(EMPTY, state, this.owned, { takeActive: state.activeId !== null && this.owned.has(state.activeId), places: this.places });
  }

  /** Start owning a project, as it is in `state`: the state before the agent touched it. */
  private own(id: string, state: Checkpointed): void {
    if (this.owned.has(id) || !this.before) return;
    const one = new Set([id]);
    const index = state.scratch.findIndex((project) => project.id === id);
    if (index >= 0) this.places.set(id, index);
    this.owned.add(id);
    this.before = overlay(this.before, state, one, { takeActive: false, places: this.places });
  }

  /** A message was sent. Opens a checkpoint unless one is still open. */
  beginTurn(): void {
    if (this.before) { this.noticeUser(); return; }
    const live = this.read();
    this.before = snapshot(EMPTY);
    this.owned = new Set();
    this.places = new Map();
    if (live.activeId !== null) this.own(live.activeId, live);
    this.before.activeId = live.activeId;
    this.before.activeFile = live.activeFile;
    this.agentLeft = this.part(live);
    this.seen = snapshot(live);
    this.userEdited = false;
    this.touched = false;
  }

  /** The message is answered. A checkpoint the agent changed nothing under is
   *  closed, so the reader's next edit is not offered back as the agent's. */
  endTurn(): void { if (this.before && !this.touched && !this.toolRunning) this.keep(); }

  /** Called before a tool runs: anything that changed since the last tool
   *  call was not the agent. */
  beforeTool(): void { this.noticeUser(); this.toolRunning = true; this.preTool = this.before ? snapshot(this.read()) : null; }

  /** Called after a tool ran: what it left is the agent's, and so is every
   *  project it changed, made or removed. */
  afterTool(): void {
    this.toolRunning = false;
    if (!this.before) return;
    const live = this.read();
    const pre = this.preTool ?? this.seen ?? live;
    this.preTool = null;
    this.seen = snapshot(live);
    if (!sameState(pre, live)) this.touched = true;
    const was = new Map(pre.scratch.map((project) => [project.id, project]));
    const now = new Map(live.scratch.map((project) => [project.id, project]));
    for (const id of new Set([...was.keys(), ...now.keys()])) {
      const a = was.get(id);
      const b = now.get(id);
      if (!a || !b || a.source !== b.source || a.name !== b.name) this.own(id, pre);
    }
    this.agentLeft = this.part(live);
  }

  private noticeUser(): void {
    // While a tool runs, a change is taken as the tool's: asking in the middle
    // of one (the panel does, to redraw) must not pin its edit on the reader.
    if (this.toolRunning) return;
    if (!this.before || !this.agentLeft) return;
    const live = this.read();
    // Another project being open is not an edit: the checkpoint waits where it is.
    if (live.activeId === null || !this.owned.has(live.activeId)) {
      const elsewhere = this.part(live);
      elsewhere.activeId = this.agentLeft.activeId;
      elsewhere.activeFile = this.agentLeft.activeFile;
      if (!sameState(this.agentLeft, elsewhere)) { this.userEdited = true; this.agentLeft = elsewhere; }
      return;
    }
    const mine = this.part(live);
    if (!sameState(this.agentLeft, mine)) {
      this.userEdited = true;
      // Fold the reader's edit in, so it is noticed once and the agent's next
      // change is still told apart from it.
      this.agentLeft = mine;
    }
  }

  /** How the owned projects stand now, with the open project as the checkpoint last knew it when the reader is elsewhere. */
  private view(): Checkpointed {
    const live = this.read();
    const now = this.part(live);
    if ((live.activeId === null || !this.owned.has(live.activeId)) && this.agentLeft) { now.activeId = this.agentLeft.activeId; now.activeFile = this.agentLeft.activeFile; }
    return now;
  }

  /** True while there is something to keep or revert. */
  get open(): boolean { return this.before !== null && !sameState(this.before, this.view()); }

  /** True when a revert would also discard changes the reader made to the
   *  checkpoint's own projects, during a turn or after it. The panel must warn
   *  before reverting. The reader's work in any other project is never at stake. */
  get userChanged(): boolean {
    if (!this.before) return false;
    this.noticeUser();
    return this.userEdited;
  }

  /** The projects this checkpoint would put back, by id. */
  get projects(): string[] { return [...this.owned]; }

  summary(): CheckpointSummary | null { return this.before ? summarize(this.before, this.view()) : null; }

  /** Accept everything since the checkpoint opened. */
  keep(): void { this.before = null; this.agentLeft = null; this.owned = new Set(); this.places = new Map(); this.userEdited = false; this.touched = false; this.preTool = null; this.seen = null; }

  /** The state to put back, and the checkpoint is closed: the live state with
   *  the checkpoint's own projects as they were, and every other project as
   *  it is now. The caller writes it with `restoreInto` and reloads the project. */
  revert(): Checkpointed | null {
    if (!this.before) return null;
    const live = this.read();
    // Where the reader is looking decides whether the open project moves: at
    // one of the checkpoint's projects, they go back to where it began.
    const here = live.activeId === null || this.owned.has(live.activeId);
    const target = overlay(live, this.before, this.owned, { takeActive: here, places: this.places });
    this.keep();
    return target;
  }

  /** The checkpoint as data, or null when none is open. */
  store(): StoredCheckpoint | null {
    if (!this.before || !this.agentLeft) return null;
    this.noticeUser();
    return { before: snapshot(this.before), agentLeft: snapshot(this.agentLeft), owned: [...this.owned], places: [...this.places], userEdited: this.userEdited };
  }

  /** Take in the checkpoint an earlier chat left open on a project this chat
   *  now works in. Its projects go back to how that chat found them, which is
   *  further back than this one saw them. */
  absorb(stored: StoredCheckpoint): void {
    if (!this.before || !this.agentLeft) { this.load(stored); return; }
    const theirs = new Set(stored.owned);
    const fresh = new Set(stored.owned.filter((id) => !this.owned.has(id)));
    for (const [id, at] of stored.places) if (!this.places.has(id)) this.places.set(id, at);
    for (const id of theirs) this.owned.add(id);
    this.before = overlay(this.before, stored.before, theirs, { takeActive: false, places: this.places });
    this.agentLeft = overlay(this.agentLeft, stored.agentLeft, fresh, { takeActive: false, places: this.places });
    // The agent is in that project now: its being open is the agent's doing, not an edit of the reader's.
    const live = this.read();
    if (live.activeId !== null && this.owned.has(live.activeId)) { this.agentLeft.activeId = live.activeId; this.agentLeft.activeFile = live.activeFile; }
    this.userEdited = this.userEdited || stored.userEdited;
    this.touched = true;
  }

  /** Open the checkpoint a stored chat had. */
  load(stored: StoredCheckpoint): void {
    this.before = snapshot(stored.before);
    this.agentLeft = snapshot(stored.agentLeft);
    this.owned = new Set(stored.owned);
    this.places = new Map(stored.places);
    this.userEdited = stored.userEdited;
    this.touched = true;
    this.toolRunning = false;
    this.preTool = null;
    this.seen = snapshot(this.read());
  }
}
