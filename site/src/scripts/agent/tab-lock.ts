// One tab owns a project's chat at a time.
//
// The owner holds a browser lock named for the project for as long as it has
// that project open; the browser releases it when the tab closes, crashes or
// lets go. Only the owner writes the stored chat, so two tabs never overwrite
// each other and nothing has to be merged. There is no taking over: a second
// tab waits, and gets the chat when the first lets go.

export interface Held { release(): void }

export interface TabLocks {
  /** Take the lock now, or answer null when another tab holds it. */
  take(name: string): Promise<Held | null>;
  /** Wait for the lock. `granted` is called with it when it comes; the returned function stops waiting. */
  wait(name: string, granted: (held: Held) => void): () => void;
}

/** The browser's locks, or null where it has none: the chat then stays in memory. */
export function browserLocks(locks: LockManager | undefined = globalThis.navigator?.locks): TabLocks | null {
  if (!locks) return null;
  const hold = (resolveHeld: (held: Held | null) => void) => (lock: Lock | null): Promise<void> | void => {
    if (!lock) { resolveHeld(null); return; }
    return new Promise<void>((release) => resolveHeld({ release }));
  };
  return {
    take: (name) => new Promise<Held | null>((resolve) => { void locks.request(name, { ifAvailable: true }, hold(resolve)).catch(() => resolve(null)); }),
    wait: (name, granted) => {
      const stop = new AbortController();
      let held: Held | null = null;
      let stopped = false;
      void locks.request(name, { signal: stop.signal }, hold((got) => { held = got; if (stopped) got?.release(); else if (got) granted(got); })).catch(() => undefined);
      return () => { stopped = true; stop.abort(); held?.release(); };
    },
  };
}

/** Locks within one page, for tests: each call to `tab()` is a tab. */
export function fakeLocks(): { tab(): TabLocks } {
  const owners = new Map<string, object>();
  const waiting = new Map<string, { tab: object; granted: (held: Held) => void }[]>();
  const held = (name: string, tab: object): Held => ({
    release: () => {
      if (owners.get(name) !== tab) return;
      owners.delete(name);
      const next = waiting.get(name)?.shift();
      if (next) { owners.set(name, next.tab); next.granted(held(name, next.tab)); }
    },
  });
  return {
    tab: () => {
      const tab = {};
      return {
        take: async (name) => { if (owners.has(name)) return null; owners.set(name, tab); return held(name, tab); },
        wait: (name, granted) => {
          if (!owners.has(name)) { owners.set(name, tab); const mine = held(name, tab); granted(mine); return () => mine.release(); }
          const entry = { tab, granted };
          waiting.set(name, [...(waiting.get(name) ?? []), entry]);
          return () => { waiting.set(name, (waiting.get(name) ?? []).filter((other) => other !== entry)); held(name, tab).release(); };
        },
      };
    },
  };
}

export const chatLockName = (projectId: string): string => `circ-agent-chat:${projectId}`;
