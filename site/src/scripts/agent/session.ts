// A reader's conversation with the agent, which may run through several
// chats. A chat ends at its length limit. With hand-over on, its last call
// writes a note, a new chat starts from that note and the project, and a
// request the old chat could not finish is carried over and run there: the
// reader sent it once and it is answered once. If the note cannot be written
// (the call fails, or the reader stops it) the new chat starts all the same,
// and every earlier chat stays readable in `closed`.
import { seedText } from './handover.ts';
import { AgentChat, untouchedNote, type EndReason, type LoopDeps, type LoopEvent, type LoopOptions } from './loop.ts';
import type { TurnMessage } from './turn-protocol.ts';

/** A chat was closed and a new one took its place. `note` is null when none
 *  could be written; `carried` when the unfinished request went with it. It is
 *  not a loop event: a listener written for one chat need not know of it. */
export interface Handover { note: string | null; carried: boolean; chats: number }

export class AgentSession {
  private chat: AgentChat;
  /** The conversations of the chats that were closed, oldest first. */
  readonly closed: TurnMessage[][] = [];
  private sending = false;
  private lastEnd: Extract<LoopEvent, { type: 'end' }> | null = null;
  private readonly chatDeps: LoopDeps;

  constructor(private readonly deps: LoopDeps, private readonly options: Pick<LoopOptions, 'handover' | 'promptLimit'> = {}, private readonly onHandover?: (handover: Handover) => void, private readonly onClosing?: () => void, resume?: TurnMessage[]) {
    // A chat's own `end` is held back: one reader message has one end, said
    // here, however many chats it ran through.
    this.chatDeps = { ...deps, emit: (event) => { if (event.type === 'end') this.lastEnd = event; else deps.emit?.(event); } };
    this.chat = new AgentChat(this.chatDeps, { ...this.chatOptions(), ...(resume?.length ? { resume } : {}) });
  }

  /** A chat tells the session when it starts to write its note. */
  private chatOptions(): LoopOptions { return { ...this.options, onNote: this.onClosing }; }

  /** Busy from the reader's message to its end, the writing of a hand-over note included. */
  get busy(): boolean { return this.sending || this.chat.busy; }
  /** With hand-over on a session is never full: the next message starts a new chat. */
  get full(): boolean { return !this.options.handover && this.chat.full; }
  /** The current chat's conversation. */
  get messages(): TurnMessage[] { return this.chat.messages; }
  get chats(): number { return this.closed.length + 1; }

  async send(text: string, signal: AbortSignal): Promise<EndReason> {
    if (this.busy) throw new Error('A message is already running.');
    this.sending = true;
    try { return await this.run(text, signal); } finally { this.sending = false; }
  }

  private async run(text: string, signal: AbortSignal): Promise<EndReason> {
    this.lastEnd = null;
    // The chat closed on an answer: this message opens the next one.
    if (this.options.handover && this.chat.full) await this.handOver(signal, false);
    let reason = await this.chat.send(text, signal, { note: await this.pageNote() });
    // The chat closed in the middle of this request: it goes on in the next
    // one, once. A request too large for a whole chat ends as full.
    if (this.options.handover && reason === 'chat_full') {
      await this.handOver(signal, true);
      reason = signal.aborted ? 'stopped' : await this.chat.send(text, signal, { carried: true, note: await this.pageNote() });
    }
    return this.finish(reason);
  }

  /** What the page tells the model about the open project ahead of a message: today, only that it is untouched. */
  private async pageNote(): Promise<string | null> {
    try { const open = await this.chatDeps.project?.(); return open?.untouched ? untouchedNote(open.name) : null; } catch { return null; }
  }

  async retry(signal: AbortSignal): Promise<EndReason> {
    this.lastEnd = null;
    return this.finish(await this.chat.retry(signal));
  }

  /** Take back the last message, if the model never answered it; see `AgentChat.withdraw`. */
  withdraw(): boolean { return !this.busy && this.chat.withdraw(); }

  /** End the current chat now or on its next model call; see `AgentChat.close`. */
  close(when: 'now' | 'next_call' | 'after_change'): void { this.chat.close(when); }

  /** Forget every chat and start one with no note. */
  reset(): void {
    this.closed.length = 0;
    this.chat = new AgentChat(this.chatDeps, this.chatOptions());
  }

  private finish(reason: EndReason): EndReason {
    const held = this.lastEnd as Extract<LoopEvent, { type: 'end' }> | null;
    this.deps.emit?.(held && held.reason === reason ? held : { type: 'end', reason });
    return reason;
  }

  /** Close the current chat and open the next from its note, written now if it was not already. */
  private async handOver(signal: AbortSignal, carried: boolean): Promise<void> {
    const note = await this.chat.writeNote(signal);
    this.closed.push(this.chat.messages);
    this.chat = new AgentChat(this.chatDeps, { ...this.chatOptions(), seed: seedText(note, carried) });
    this.onHandover?.({ note, carried, chats: this.chats });
  }
}
