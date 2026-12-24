// Who is using the agent, as the panel sees it. Two things implement it. The
// stand-in here talks to no server, proves nothing about anyone, and exists
// so the panel's sign-in, consent and account screens can be built and looked
// at in development. The real one, against the hosted service, is
// `hosted-auth.ts`. Both keep this interface.
//
// The order of a first sign-in is the service's: the reader agrees to the
// terms in the page, and only then is sent to the provider, because the
// service takes no sign-in that does not name the policy agreed to.
import { FREE_DAILY_MESSAGES, type SignInFailure } from './account-protocol.ts';

export type AuthProvider = 'github' | 'google';

export interface AuthUser { name: string; email: string; providers: AuthProvider[]; plan: string }

/** Why nobody is signed in after a sign-in was tried: one of the service's
 *  reasons, or one of the page's own. `session`: the sign-in finished and the
 *  service still does not know this browser. `unreachable`: the service did
 *  not answer. */
export type AuthReason = SignInFailure | 'session' | 'unreachable';
/** A change the reader asked for that did not happen; what they see is as it was before. */
export type AuthProblem = 'sign_out' | 'consent' | 'export' | 'delete';
/** A copy of what the service holds about the account: a file's name and its text. */
export interface AuthExport { name: string; text: string }

export type AuthState =
  /** Sign-in is not in force: the panel behaves as it does without it. */
  | { status: 'off' }
  /** The service is being asked who this is. Nothing can be sent yet. */
  | { status: 'checking' }
  /** `deleted`: the reader has just deleted their account. */
  | { status: 'signed_out'; reason?: AuthReason; deleted?: true }
  /** Signed in, on an earlier policy than the one in force: the terms are to be agreed again. */
  | { status: 'consent'; user: AuthUser; problem?: AuthProblem }
  | { status: 'signed_in'; user: AuthUser; problem?: AuthProblem; suspended?: true }
  /** The session ended while the tab was open. The chat stays; a new sign-in continues it. */
  | { status: 'expired' };

/** What the account has used, as the service counts it. */
export interface AuthUsage {
  /** Messages. `resetsAt` is an ISO time. */
  today: { left: number; limit: number; resetsAt: string };
  /** The month's allowance: the part used, from 0 to 1, and the ISO time it starts again. */
  month: { used: number; resetsAt: string };
}

export interface Auth {
  /** What is left, for someone signed in, once the service has said. */
  usage(): AuthUsage | null;
  /** Ask the service again. The panel calls it when a message ends, so the count is the service's and not a guess. */
  refresh(): Promise<void>;
  /** Everything the service holds about the account. Null, with the `export` problem on the state, when it could not be fetched. */
  exportData(): Promise<AuthExport | null>;
  /** Delete the account at the service. True leaves the reader signed out, with `deleted`; false leaves them signed in, with the `delete` problem. */
  deleteAccount(): Promise<boolean>;
  state(): AuthState;
  onChange(listener: () => void): () => void;
  /** Of the stand-in alone: what the account page says so that nobody takes it for real. */
  readonly standIn?: string;
  /** Send the reader to the provider. The page calls it once the terms are
   *  agreed, or at once for someone whose session ended and who agreed
   *  before. The real one leaves the page and never resolves; a failure is
   *  the `reason` of the state that follows. */
  signIn(provider: AuthProvider): Promise<void>;
  /** Agree to the policy in force, for an account on an earlier one. */
  accept(): void;
  signOut(): void;
  /** The service said the session is over. Nothing happens unless someone was signed in. */
  expire(): void;
  /** The service said the account agreed to an earlier policy than the one in force: the terms are to be agreed again. Nothing happens unless someone was signed in. */
  needConsent(): void;
}

/** What the stand-in keeps between visits: whether it is in force, and where the reader had got to. */
export interface StandInRecord { on: boolean; status: 'signed_out' | 'consent' | 'signed_in' | 'expired'; provider: AuthProvider | null; agreed: boolean }

export const STAND_IN_KEY = 'circ.agent.auth.stand-in';
export const STAND_IN_NOTE = 'This is a stand-in. No account exists and nothing here is sent anywhere.';
export const STAND_IN_USER = { name: 'Ada L.', email: 'ada@example.org', plan: 'Free' };

const blank = (): StandInRecord => ({ on: false, status: 'signed_out', provider: null, agreed: false });

/** A stored record as this code understands it; anything else starts over. */
export function readStandIn(raw: string | null): StandInRecord {
  if (!raw) return blank();
  try {
    const value = JSON.parse(raw) as Partial<StandInRecord> | null;
    if (!value || typeof value !== 'object') return blank();
    const status = (['signed_out', 'consent', 'signed_in', 'expired'] as const).find((name) => name === value.status) ?? 'signed_out';
    const provider = value.provider === 'github' || value.provider === 'google' ? value.provider : null;
    // Past sign-in there is always a provider; a record without one is signed out.
    return { on: value.on === true, status: provider === null && status !== 'expired' ? 'signed_out' : status, provider, agreed: value.agreed === true };
  } catch { return blank(); }
}

export interface StandInAuth extends Auth {
  readonly standIn: string;
  /** Pretend this many messages are left today, of the free daily total. */
  setLeft(left: number): void;
  /** Put sign-in in force, or take it away again. Off, the panel asks for nothing. */
  enable(on?: boolean): void;
  /** Forget everything, the agreement included, as a first visit. */
  reset(): void;
  /** Make the next sign-in fail, as a provider that turned the reader away. */
  failNext(): void;
  /** Show the state the real sign-in is in while the service is being asked who this is. Off, the state is what it was. Not stored. */
  checking(on?: boolean): void;
  /** Show the signed-in account as one the operator suspended, or lift that. Not stored; nothing happens to the state unless someone is signed in. */
  suspend(on?: boolean): void;
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/** Sign-in with nobody behind it. `wait` is how long a provider takes to answer. */
export function createStandInAuth(options: { storage?: Storage | null; wait?: number } = {}): StandInAuth {
  const storage = options.storage ?? null;
  const wait = options.wait ?? 500;
  let record = readStandIn(storage?.getItem(STAND_IN_KEY) ?? null);
  let failing = false;
  /** Messages left today, of the free daily total. Made up, and not stored. */
  let left: number = FREE_DAILY_MESSAGES;
  /** Why the last sign-in failed. Not stored: a visit later starts clean. */
  let reason: AuthReason | undefined;
  /** The account was just deleted. Not stored either. */
  let deleted = false;
  /** The two states only a hook reaches. Not stored either. */
  let asking = false;
  let suspended = false;
  const tell = () => { for (const listener of Array.from(listeners)) listener(); };
  const listeners = new Set<() => void>();
  const commit = (next: StandInRecord, why?: AuthReason) => {
    record = next;
    reason = why;
    deleted = false;
    try { storage?.setItem(STAND_IN_KEY, JSON.stringify(record)); } catch { /* A full or closed store loses the stand-in's place, nothing more. */ }
    for (const listener of Array.from(listeners)) listener();
  };
  const user = (): AuthUser => ({ ...STAND_IN_USER, providers: record.provider ? [record.provider] : [] });
  return {
    state: () => {
      if (!record.on) return { status: 'off' };
      if (asking) return { status: 'checking' };
      if (record.status === 'signed_in' && suspended) return { status: 'signed_in', user: user(), suspended: true };
      if (record.status === 'consent') return { status: 'consent', user: user() };
      if (record.status === 'signed_in') return { status: 'signed_in', user: user() };
      if (record.status === 'signed_out') return reason ? { status: 'signed_out', reason } : deleted ? { status: 'signed_out', deleted: true } : { status: 'signed_out' };
      return { status: record.status };
    },
    standIn: STAND_IN_NOTE,
    usage: () => {
      if (!record.on || asking || record.status !== 'signed_in') return null;
      const now = new Date();
      // As the service counts: the day ends at midnight UTC, the month on its first day.
      return { today: { left, limit: FREE_DAILY_MESSAGES, resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString() }, month: { used: (FREE_DAILY_MESSAGES - left) / (FREE_DAILY_MESSAGES * 10), resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString() } };
    },
    refresh: async () => {},
    exportData: async () => (record.on && record.status === 'signed_in' ? { name: 'circ-account-stand-in.json', text: `${JSON.stringify({ note: STAND_IN_NOTE, user: user() }, null, 2)}\n` } : null),
    deleteAccount: async () => {
      if (!record.on || record.status !== 'signed_in') return false;
      left = FREE_DAILY_MESSAGES;
      commit({ ...record, status: 'signed_out', provider: null, agreed: false });
      deleted = true;
      for (const listener of Array.from(listeners)) listener();
      return true;
    },
    setLeft: (value) => { left = Math.max(0, Math.min(FREE_DAILY_MESSAGES, Math.floor(value))); for (const listener of Array.from(listeners)) listener(); },
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    signIn: (provider) => new Promise<void>((resolve) => {
      setTimeout(() => {
        if (failing) { failing = false; commit({ ...record, status: 'signed_out', provider: null }, 'provider'); resolve(); return; }
        // The terms were agreed in the page before this was called.
        commit({ ...record, provider, status: 'signed_in', agreed: true });
        resolve();
      }, wait);
    }),
    accept: () => { if (record.status === 'consent') commit({ ...record, status: 'signed_in', agreed: true }); },
    signOut: () => commit({ ...record, status: 'signed_out', provider: null }),
    expire: () => { if (record.status === 'signed_in') commit({ ...record, status: 'expired' }); },
    needConsent: () => { if (record.status === 'signed_in') commit({ ...record, status: 'consent', agreed: false }); },
    enable: (on = true) => commit({ ...record, on }),
    reset: () => { asking = false; suspended = false; commit({ ...blank(), on: record.on }); },
    failNext: () => { failing = true; },
    checking: (on = true) => { asking = on; tell(); },
    suspend: (on = true) => { suspended = on; tell(); },
  };
}
