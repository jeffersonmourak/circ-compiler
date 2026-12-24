// Who is using the agent, as the panel sees it. The hosted service does not
// have sign-in yet, so the only implementation here is a stand-in: it talks
// to no server, proves nothing about anyone, and exists so the panel's
// sign-in, consent and account screens can be built and looked at. A real one
// replaces `createStandInAuth` and keeps this interface.

export type AuthProvider = 'github' | 'google';

export interface AuthUser { name: string; email: string; providers: AuthProvider[]; plan: string }

export type AuthState =
  /** Sign-in is not in force: the panel behaves as it does without it. */
  | { status: 'off' }
  | { status: 'signed_out' }
  /** Signed in for the first time: the terms are still to be agreed. */
  | { status: 'consent'; user: AuthUser }
  | { status: 'signed_in'; user: AuthUser; shareText: boolean }
  /** The session ended while the tab was open. The chat stays; a new sign-in continues it. */
  | { status: 'expired' };

export interface Auth {
  /** Of the stand-in alone: what the account page says so that nobody takes it for real. */
  readonly standIn?: string;
  state(): AuthState;
  onChange(listener: () => void): () => void;
  /** Resolves once the provider has answered. Rejects when it could not. */
  signIn(provider: AuthProvider): Promise<void>;
  /** Agree to the terms. `shareText` is the optional analytics choice. */
  accept(choices: { shareText: boolean }): void;
  setShareText(share: boolean): void;
  signOut(): void;
  /** The service said the session is over. Nothing happens unless someone was signed in. */
  expire(): void;
  /** The service said the account agreed to an earlier policy than the one in force: the terms are to be agreed again. Nothing happens unless someone was signed in. */
  needConsent(): void;
}

/** What the stand-in keeps between visits: whether it is in force, and where the reader had got to. */
export interface StandInRecord { on: boolean; status: 'signed_out' | 'consent' | 'signed_in' | 'expired'; provider: AuthProvider | null; agreed: boolean; shareText: boolean }

export const STAND_IN_KEY = 'circ.agent.auth.stand-in';
export const STAND_IN_NOTE = 'This is a stand-in. No account exists and nothing here is sent anywhere.';
export const STAND_IN_USER = { name: 'Ada L.', email: 'ada@example.org', plan: 'Free' };

const blank = (): StandInRecord => ({ on: false, status: 'signed_out', provider: null, agreed: false, shareText: false });

/** A stored record as this code understands it; anything else starts over. */
export function readStandIn(raw: string | null): StandInRecord {
  if (!raw) return blank();
  try {
    const value = JSON.parse(raw) as Partial<StandInRecord> | null;
    if (!value || typeof value !== 'object') return blank();
    const status = (['signed_out', 'consent', 'signed_in', 'expired'] as const).find((name) => name === value.status) ?? 'signed_out';
    const provider = value.provider === 'github' || value.provider === 'google' ? value.provider : null;
    // Past sign-in there is always a provider; a record without one is signed out.
    return { on: value.on === true, status: provider === null && status !== 'expired' ? 'signed_out' : status, provider, agreed: value.agreed === true, shareText: value.shareText === true };
  } catch { return blank(); }
}

export interface StandInAuth extends Auth {
  readonly standIn: string;
  /** Put sign-in in force, or take it away again. Off, the panel asks for nothing. */
  enable(on?: boolean): void;
  /** Forget everything, the agreement included, as a first visit. */
  reset(): void;
  /** Make the next sign-in fail, as a provider that turned the reader away. */
  failNext(): void;
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/** Sign-in with nobody behind it. `wait` is how long a provider takes to answer. */
export function createStandInAuth(options: { storage?: Storage | null; wait?: number } = {}): StandInAuth {
  const storage = options.storage ?? null;
  const wait = options.wait ?? 500;
  let record = readStandIn(storage?.getItem(STAND_IN_KEY) ?? null);
  let failing = false;
  const listeners = new Set<() => void>();
  const commit = (next: StandInRecord) => {
    record = next;
    try { storage?.setItem(STAND_IN_KEY, JSON.stringify(record)); } catch { /* A full or closed store loses the stand-in's place, nothing more. */ }
    for (const listener of Array.from(listeners)) listener();
  };
  const user = (): AuthUser => ({ ...STAND_IN_USER, providers: record.provider ? [record.provider] : [] });
  return {
    state: () => {
      if (!record.on) return { status: 'off' };
      if (record.status === 'consent') return { status: 'consent', user: user() };
      if (record.status === 'signed_in') return { status: 'signed_in', user: user(), shareText: record.shareText };
      return { status: record.status };
    },
    standIn: STAND_IN_NOTE,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    signIn: (provider) => new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        if (failing) { failing = false; reject(new Error(`${provider === 'github' ? 'GitHub' : 'Google'} did not finish the sign-in.`)); return; }
        commit({ ...record, provider, status: record.agreed ? 'signed_in' : 'consent' });
        resolve();
      }, wait);
    }),
    accept: ({ shareText }) => { if (record.status === 'consent') commit({ ...record, status: 'signed_in', agreed: true, shareText }); },
    setShareText: (share) => { if (record.status === 'signed_in') commit({ ...record, shareText: share }); },
    signOut: () => commit({ ...record, status: 'signed_out', provider: null }),
    expire: () => { if (record.status === 'signed_in') commit({ ...record, status: 'expired' }); },
    needConsent: () => { if (record.status === 'signed_in') commit({ ...record, status: 'consent', agreed: false }); },
    enable: (on = true) => commit({ ...record, on }),
    reset: () => commit({ ...blank(), on: record.on }),
    failNext: () => { failing = true; },
  };
}
