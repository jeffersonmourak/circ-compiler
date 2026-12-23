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
// One checkpoint is open at a time. It opens at the first message after the
// last Keep or Revert and stays open across later messages, so Revert returns
// to the state the reader last accepted, not to the previous message.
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

/**
 * The open checkpoint of one chat.
 *
 * The loop calls `beginTurn` when a message is sent, `beforeTool` and
 * `afterTool` around every tool call, and the panel calls `keep` or `revert`.
 * `read` returns the live envelope; nothing here writes to it.
 */
export class CheckpointLog {
  private before: Checkpointed | null = null;
  /** The state as the agent last left it. A difference from the live state
   *  is, by elimination, the reader's doing. */
  private agentLeft: Checkpointed | null = null;
  private userEdited = false;
  private toolRunning = false;

  constructor(private readonly read: () => Checkpointed) {}

  /** A message was sent. Opens a checkpoint unless one is still open. */
  beginTurn(): void {
    if (this.before) { this.noticeUser(); return; }
    this.before = snapshot(this.read());
    this.agentLeft = snapshot(this.before);
    this.userEdited = false;
  }

  /** Called before a tool runs: anything that changed since the last tool
   *  call was not the agent. */
  beforeTool(): void { this.noticeUser(); this.toolRunning = true; }

  /** Called after a tool ran: what it left is the agent's. */
  afterTool(): void { this.toolRunning = false; if (this.before) this.agentLeft = snapshot(this.read()); }

  private noticeUser(): void {
    // While a tool runs, a change is taken as the tool's: asking in the middle
    // of one (the panel does, to redraw) must not pin its edit on the reader.
    if (this.toolRunning) return;
    if (this.before && this.agentLeft && !sameState(this.agentLeft, this.read())) {
      this.userEdited = true;
      // Fold the reader's edit in, so it is noticed once and the agent's next
      // change is still told apart from it.
      this.agentLeft = snapshot(this.read());
    }
  }

  /** True while there is something to keep or revert. */
  get open(): boolean { return this.before !== null && !sameState(this.before, this.read()); }

  /** True when a revert would also discard changes the reader made, during a
   *  turn or after it. The panel must warn before reverting. */
  get userChanged(): boolean {
    if (!this.before) return false;
    this.noticeUser();
    return this.userEdited;
  }

  summary(): CheckpointSummary | null { return this.before ? summarize(this.before, this.read()) : null; }

  /** Accept everything since the checkpoint opened. */
  keep(): void { this.before = null; this.agentLeft = null; this.userEdited = false; }

  /** The state to put back, and the checkpoint is closed. The caller writes
   *  it with `restoreInto` and reloads the project. */
  revert(): Checkpointed | null {
    const target = this.before;
    this.keep();
    return target;
  }
}
