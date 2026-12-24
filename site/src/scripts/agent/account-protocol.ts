// The account, as the page and the hosted service agree on it.
//
// The service lives in another repository (circ-services) and keeps a copy
// of this file, as it does of `turn-protocol.ts`. It holds what both sides
// must spell the same way: the addresses, what `GET /v1/me` answers, what
// `PATCH /v1/me` takes, and the words a sign-in comes back with. It imports
// nothing, so the copy stands alone.
//
// `site/test/agent-wire-shape.test.ts` holds this file to a hash. A change
// here is a change for the service too: follow the steps in that test.

/** The version of the privacy policy the site shows. A sign-up agrees to it
 *  by this name, and the service takes no sign-up that names another. Raise
 *  it with the policy's text; the service's own setting must follow. */
export const POLICY_VERSION = '2026-12';

export type AccountProvider = 'github' | 'google';
export const ACCOUNT_PROVIDERS: readonly AccountProvider[] = ['github', 'google'];

/** The service's addresses, as paths under its origin. */
export const ACCOUNT_PATHS = {
  /** `GET` and a full-page navigation: sends the reader to the provider. */
  start: (provider: AccountProvider): string => `/auth/${provider}/start`,
  /** `POST`: ends the session. */
  logout: '/auth/logout',
  /** `GET`, `PATCH`, `DELETE`. */
  me: '/v1/me',
  /** `GET`: everything the service holds about the account, as a file. */
  export: '/v1/me/export',
} as const;

/** The messages a free account may send in a day. The service's default limit
 *  and the words on the sign-in card are both this number: the card is shown
 *  to a reader who is signed out, before the service can be asked. The limit
 *  an account really has is `today.limit` of `GET /v1/me`. */
export const FREE_DAILY_MESSAGES = 30;

/** The query of `start`: the policy the reader agreed to, and where on the site to come back to. */
export const START_QUERY = { consent: 'consent', return: 'return' } as const;

/** What the service adds to the return address: `?signin=ok`, or `?signin=failed&reason=…`. */
export const RETURN_QUERY = { outcome: 'signin', reason: 'reason' } as const;
export type SignInOutcome = 'ok' | 'failed';

/** Why a sign-in did not happen.
 *  - `consent`: the page named no policy version, or not the one in force.
 *  - `rate_limited`: too many sign-ins from this address for now.
 *  - `state`: the sign-in took too long, or did not start in this browser.
 *  - `denied`: the reader said no at the provider.
 *  - `provider`: the provider failed or answered something unusable.
 *  - `email_unverified`: the provider has no verified email for the account. */
export const SIGN_IN_FAILURES = ['consent', 'rate_limited', 'state', 'denied', 'provider', 'email_unverified'] as const;
export type SignInFailure = (typeof SIGN_IN_FAILURES)[number];

/** What `GET /v1/me` and `PATCH /v1/me` answer. Times are ISO 8601; money is in micro-dollars. */
export interface Me {
  user: { id: string; email: string; displayName: string; createdAt: string; providers: AccountProvider[] };
  /** The messages of a day, as the panel shows them. */
  today: { limit: number; used: number; left: number; resetsAt: string };
  /** What the account may cost in its credit month. */
  month: { limitMicros: number; usedMicros: number; leftMicros: number; resetsAt: string };
  /** The policy the account agreed to, and whether it is the one in force. */
  consent: { version: string; at: string; current: boolean };
  /** False when the agent is switched off for everyone. */
  agentOn: boolean;
  /** True for an account the operator suspended: the agent takes no message of it. */
  suspended: boolean;
}

/** What `PATCH /v1/me` takes: this and nothing else. `consent` must name the policy in force. */
export type MePatch = { consent: string };

/** The address that starts a sign-in, under the service's origin. `back` is a path on the site. */
export function signInAddress(origin: string, provider: AccountProvider, back: string): string {
  const query = new URLSearchParams({ [START_QUERY.consent]: POLICY_VERSION, [START_QUERY.return]: back });
  return `${origin}${ACCOUNT_PATHS.start(provider)}?${query}`;
}

/** What a return address says about a sign-in, and the address without it. Null when it says nothing. */
export function readSignInReturn(search: string): { outcome: SignInOutcome; reason: SignInFailure | null; rest: string } | null {
  const query = new URLSearchParams(search);
  const outcome = query.get(RETURN_QUERY.outcome);
  if (outcome !== 'ok' && outcome !== 'failed') return null;
  const named = query.get(RETURN_QUERY.reason);
  const reason = outcome === 'failed' ? (SIGN_IN_FAILURES.find((one) => one === named) ?? 'provider') : null;
  query.delete(RETURN_QUERY.outcome);
  query.delete(RETURN_QUERY.reason);
  const rest = query.toString();
  return { outcome, reason, rest: rest ? `?${rest}` : '' };
}
