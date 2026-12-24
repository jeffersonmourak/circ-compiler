// Sign-in against the hosted service: the real `Auth`.
//
// The service knows a reader by a cookie on its own origin, set at the end of
// a sign-in with GitHub or Google. A sign-in is a full-page trip: this page
// sends the reader to the service, the service to the provider, and the
// provider's answer comes back here as `?signin=ok` or
// `?signin=failed&reason=…` on the address the reader left from. So nothing
// here waits for a sign-in to finish. A new page load finds out who it is by
// asking `GET /v1/me`.
//
// What is carried over the trip is kept in the tab's session storage and
// taken out on return: the reader's choice about sharing message text, made
// on the terms they agreed to before leaving.
import { ACCOUNT_PATHS, POLICY_VERSION, readSignInReturn, signInAddress, type Me, type MePatch } from './account-protocol.ts';
import type { Auth, AuthProblem, AuthProvider, AuthState, AuthUsage, AuthUser } from './auth.ts';

/** The tab's session storage key for what a sign-in carries over the trip. */
export const SIGN_IN_CARRY_KEY = 'circ.agent.sign-in';
/** The one plan there is. */
export const PLAN = 'Free';

/** The page's address, as the sign-in needs it. In the browser: `browserPage()`. */
export interface AuthPage {
  /** The query of the address, with its `?`. */
  search(): string;
  /** The path, query and fragment to come back to. */
  here(): string;
  /** Put this query in the address bar in place of the present one, without loading anything. */
  setSearch(search: string): void;
  /** Leave for another address. */
  go(address: string): void;
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** As much of `fetch` as this needs. */
export type Fetcher = (address: string, init?: RequestInit) => Promise<Response>;

export interface HostedAuth extends Auth {
  /** Settles when the first answer about who this is has come. */
  readonly ready: Promise<void>;
  /** What the service last said about the account. Null when nobody is signed in. */
  me(): Me | null;
}

/** The account's counts, as the panel shows them. */
export const usageOf = (me: Me): AuthUsage => ({
  today: { left: Math.max(0, me.today.left), limit: me.today.limit, resetsAt: me.today.resetsAt },
  month: { used: me.month.limitMicros > 0 ? Math.min(1, Math.max(0, me.month.usedMicros / me.month.limitMicros)) : 0, resetsAt: me.month.resetsAt },
});
const userOf = (me: Me): AuthUser => ({ name: me.user.displayName, email: me.user.email, providers: me.user.providers, plan: PLAN });

export function createHostedAuth(deps: { api: string; fetch: Fetcher; page: AuthPage; storage: Storage | null }): HostedAuth {
  const api = deps.api.replace(/\/+$/, '');
  const listeners = new Set<() => void>();
  let state: AuthState = { status: 'checking' };
  let me: Me | null = null;
  /** The status now, read afresh: a reply can arrive after the state has moved on. */
  const status = (): AuthState['status'] => state.status;
  const set = (next: AuthState) => { state = next; for (const listener of Array.from(listeners)) listener(); };
  /** The state an account's standing with the service comes to. */
  const standing = (account: Me, problem?: AuthProblem): AuthState => account.consent.current
    ? { status: 'signed_in', user: userOf(account), shareText: account.traceText, ...(problem ? { problem } : {}) }
    : { status: 'consent', user: userOf(account), ...(problem ? { problem } : {}) };
  const known = (account: Me, problem?: AuthProblem) => { me = account; set(standing(account, problem)); };

  /** `GET /v1/me`: the account, null for nobody signed in, or 'unreachable'. */
  const ask = async (): Promise<Me | null | 'unreachable'> => {
    try {
      const response = await deps.fetch(`${api}${ACCOUNT_PATHS.me}`, { credentials: 'include' });
      if (response.status === 401) return null;
      if (!response.ok) return 'unreachable';
      return (await response.json()) as Me;
    } catch { return 'unreachable'; }
  };
  /** `PATCH /v1/me`: the account as it now is, or null when the change was not made. */
  const change = async (patch: MePatch): Promise<Me | null> => {
    try {
      const response = await deps.fetch(`${api}${ACCOUNT_PATHS.me}`, { method: 'PATCH', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      return response.ok ? ((await response.json()) as Me) : null;
    } catch { return null; }
  };

  /** What the reader chose before leaving for the provider, taken out of the tab's storage. */
  const takeCarried = (): { shareText: boolean } | null => {
    try {
      const raw = deps.storage?.getItem(SIGN_IN_CARRY_KEY) ?? null;
      deps.storage?.removeItem(SIGN_IN_CARRY_KEY);
      const value = raw ? (JSON.parse(raw) as { shareText?: unknown }) : null;
      return value && typeof value.shareText === 'boolean' ? { shareText: value.shareText } : null;
    } catch { return null; }
  };

  const start = async (): Promise<void> => {
    const back = readSignInReturn(deps.page.search());
    // The service's words leave the address bar at once: a reload or a shared link must not repeat them.
    if (back) deps.page.setSearch(back.rest);
    const carried = takeCarried();
    if (back?.outcome === 'failed') { me = null; set({ status: 'signed_out', reason: back.reason ?? 'provider' }); return; }
    let account = await ask();
    if (account === 'unreachable') { me = null; set({ status: 'signed_out', reason: 'unreachable' }); return; }
    // A sign-in that the service says finished, and a service that then knows nobody: the cookie was not kept.
    if (account === null) { me = null; set(back?.outcome === 'ok' ? { status: 'signed_out', reason: 'session' } : { status: 'signed_out' }); return; }
    // The choice made on the terms, now that there is an account to hold it.
    if (back?.outcome === 'ok' && carried && carried.shareText !== account.traceText) account = (await change({ traceText: carried.shareText })) ?? account;
    known(account);
  };
  const ready = start();

  return {
    state: () => state,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    ready,
    me: () => me,
    usage: () => (me && (state.status === 'signed_in' || state.status === 'consent') ? usageOf(me) : null),
    refresh: async () => {
      if (state.status !== 'signed_in' && state.status !== 'consent') return;
      const account = await ask();
      if (account === 'unreachable') return;
      if (account === null) { me = null; set(state.status === 'signed_in' ? { status: 'expired' } : { status: 'signed_out' }); return; }
      known(account);
    },
    signIn: (provider: AuthProvider, choices) => {
      try {
        if (choices) deps.storage?.setItem(SIGN_IN_CARRY_KEY, JSON.stringify({ shareText: choices.shareText }));
        else deps.storage?.removeItem(SIGN_IN_CARRY_KEY);
      } catch { /* Without storage the choice is not carried: sharing stays as the account has it, off for a new one. */ }
      deps.page.go(signInAddress(api, provider, deps.page.here()));
      // The page is leaving. What happened is read from the address it comes back to.
      return new Promise<void>(() => {});
    },
    accept: () => {
      if (state.status !== 'consent' || !me) return;
      const user = state.user;
      // Not saved: the terms stay up and say so. What the service last said of the account may be older than its refusal.
      void change({ consent: POLICY_VERSION }).then((account) => { if (status() !== 'consent') return; if (account) known(account); else set({ status: 'consent', user, problem: 'consent' }); });
    },
    setShareText: (share) => {
      if (state.status !== 'signed_in' || !me) return;
      const before = me;
      // Shown at once, and put back if the service did not take it.
      set({ status: 'signed_in', user: state.user, shareText: share });
      void change({ traceText: share }).then((account) => { if (status() === 'signed_in') known(account ?? before, account ? undefined : 'share'); });
    },
    signOut: () => {
      if (state.status === 'signed_out' || state.status === 'checking' || state.status === 'off') return;
      const before = { state, me };
      me = null;
      set({ status: 'signed_out' });
      // An ended session has nothing to end at the service.
      if (before.state.status === 'expired') return;
      void (async () => {
        let ended = false;
        try { ended = (await deps.fetch(`${api}${ACCOUNT_PATHS.logout}`, { method: 'POST', credentials: 'include' })).ok; } catch { ended = false; }
        // Still signed in at the service: say so, not that they are out.
        if (!ended && status() === 'signed_out' && before.me) known(before.me, 'sign_out');
      })();
    },
    exportData: async () => {
      if (state.status !== 'signed_in' || !me) return null;
      const before = me;
      let text: string | null = null;
      try {
        const response = await deps.fetch(`${api}${ACCOUNT_PATHS.export}`, { credentials: 'include' });
        if (response.status === 401) { me = null; set({ status: 'expired' }); return null; }
        if (response.ok) text = await response.text();
      } catch { text = null; }
      if (text === null) { if (status() === 'signed_in') known(before, 'export'); return null; }
      // A problem shown for an earlier try is over.
      if (status() === 'signed_in' && 'problem' in state) known(before);
      // The name is made here: a page on another origin is not shown the one the service gives.
      return { name: `circ-account-${new Date().toISOString().slice(0, 10)}.json`, text };
    },
    deleteAccount: async () => {
      if (state.status !== 'signed_in' || !me) return false;
      const before = me;
      let gone = false;
      try {
        const response = await deps.fetch(`${api}${ACCOUNT_PATHS.me}`, { method: 'DELETE', credentials: 'include' });
        // A session that ended is not a deleted account: the reader must sign in to delete it.
        if (response.status === 401) { me = null; set({ status: 'expired' }); return false; }
        gone = response.status === 204;
      } catch { gone = false; }
      if (!gone) { if (status() === 'signed_in') known(before, 'delete'); return false; }
      me = null;
      try { deps.storage?.removeItem(SIGN_IN_CARRY_KEY); } catch { /* nothing was carried */ }
      set({ status: 'signed_out', deleted: true });
      return true;
    },
    expire: () => { if (state.status === 'signed_in') { me = null; set({ status: 'expired' }); } },
    needConsent: () => { if (state.status === 'signed_in') set({ status: 'consent', user: state.user }); },
  };
}

/** The browser's address bar, for `createHostedAuth`. */
export function browserPage(): AuthPage {
  return {
    search: () => window.location.search,
    here: () => `${window.location.pathname}${readSignInReturn(window.location.search)?.rest ?? window.location.search}${window.location.hash}`,
    setSearch: (search) => window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`),
    go: (address) => window.location.assign(address),
  };
}
