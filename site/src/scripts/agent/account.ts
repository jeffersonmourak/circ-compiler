// The panel's sign-in, consent and account screens, drawn from an `Auth`.
// None of it is in the transcript: it is the reader's standing with the
// service, not part of a chat, so nothing here is stored with one.
import type { Auth, AuthProblem, AuthProvider, AuthReason, AuthState, AuthUsage } from './auth.ts';
import { describeDay, describeWait } from './states.ts';

/** What the screens say. The numbers and the provider are the service's promises, written once here. */
export const ACCOUNT_TEXT = {
  signIn: { title: 'Sign in to start', body: 'Free, 30 messages a day.', terms: 'By continuing you agree to the Terms and the Privacy policy.' },
  again: { title: 'Sign in again to continue', body: 'Your session ended. This chat and your message are kept in this tab.' },
  sent: 'Your messages and the files the agent reads are sent to Anthropic, the model provider.',
  kept: 'circ’s server keeps your email, your sign-in id and usage counts. It stores no prompts, replies or project source.',
  outside: 'Rather use your own agent?',
  outsideLink: 'Connect an outside agent',
  consent: { title: 'Before you start', again: 'The privacy policy changed', cancelBefore: 'Cancel', sentTitle: 'Sent to the model provider', keptTitle: 'Kept by circ', agree: 'I agree to the Terms and the Privacy policy', agreeHint: 'Needed to use the agent.', share: 'Share my message text to improve the agent', shareHint: 'Optional. You can change it later under Account.', start: 'Start', cancel: 'Cancel and sign out' },
  account: { share: 'Share my message text to improve the agent', shareOff: 'Off: only token counts, tool names and outcomes are recorded.', shareOn: 'On: the text of your messages is recorded too, with PostHog, the analytics provider.', signOut: 'Sign out' },
  checking: { placeholder: 'Checking your sign-in…', foot: 'checking' },
  /** Why a sign-in did not happen: one line for each reason the service or the page gives. */
  reasons: {
    consent: 'The privacy policy changed while you were signing in. Read it and try again.',
    rate_limited: 'Too many sign-ins from this network. Wait a few minutes and try again.',
    state: 'The sign-in took too long, or began in another browser. Try again.',
    denied: 'You cancelled at the provider. Nothing was shared.',
    provider: 'The provider could not finish the sign-in. Try again, or use the other one.',
    email_unverified: 'That account has no verified email. Verify it with the provider, or use the other one.',
    session: 'The sign-in finished, but this browser did not keep it. Allow cookies for circ-lang.org and try again.',
    unreachable: 'The agent service could not be reached. Try again in a moment.',
  } satisfies Record<AuthReason, string>,
  /** A change that did not happen. */
  problems: {
    sign_out: 'Signing out did not finish. You are still signed in. Try again.',
    share: 'That change was not saved. Try again.',
    consent: 'Your agreement was not saved. Try again.',
  } satisfies Record<AuthProblem, string>,
  failed: 'The sign-in did not finish. Try again.',
};

export const PROVIDER_NAME: Record<AuthProvider, string> = { github: 'GitHub', google: 'Google' };

/** What the composer and the footer say while the reader may not send. Null when they may. */
/** "27 left today", and when none is left, when the count starts again. */
export function describeLeft(usage: AuthUsage, now: number): string {
  const resets = Date.parse(usage.today.resetsAt);
  if (usage.today.left > 0 || !Number.isFinite(resets) || resets <= now) return `${usage.today.left} left today`;
  return `0 left today · resets in ${describeWait(resets - now)}`;
}

/** The two lines of the account page: today's messages and the month's allowance. */
export function describeUsage(usage: AuthUsage, now: number): { today: string; month: string } {
  const day = Date.parse(usage.today.resetsAt);
  const month = Date.parse(usage.month.resetsAt);
  const share = Math.round(usage.month.used * 100);
  return {
    today: `${usage.today.left} of ${usage.today.limit} messages left${Number.isFinite(day) && day > now ? ` · resets in ${describeWait(day - now)}` : ''}`,
    // Anything used shows as at least 1%, and only an allowance used up shows as 100%.
    month: `${usage.month.used > 0 && share === 0 ? 1 : usage.month.used < 1 && share === 100 ? 99 : share}% of the monthly allowance used${Number.isFinite(month) ? ` · resets on ${describeDay(month)}` : ''}`,
  };
}

export function describeLock(state: AuthState): { placeholder: string; foot: string } | null {
  if (state.status === 'signed_out') return { placeholder: 'Sign in to ask…', foot: 'not signed in' };
  if (state.status === 'expired') return { placeholder: 'Sign in again to ask…', foot: 'not signed in' };
  if (state.status === 'consent') return { placeholder: 'Agree to start…', foot: 'not started' };
  if (state.status === 'checking') return ACCOUNT_TEXT.checking;
  return null;
}

export interface AccountView {
  /** Sign-in and consent, shown in the chat. */
  gate: HTMLElement;
  /** The Account tab's page. */
  page: HTMLElement;
  /** The Account tab's button, for the head. */
  tab: HTMLButtonElement;
  /** Draw again from the auth's state. Returns what the composer must show, or null. */
  sync(): { placeholder: string; foot: string } | null;
  destroy(): void;
}

/** `beforeLeave` is called just before a sign-in takes the reader off the page. */
export function mountAccount(doc: Document, auth: Auth, hooks: { showChat(): void; showAccount(): void; onChange(): void; connectOutside: (() => void) | null; beforeLeave?: () => void }): AccountView {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => { const node = doc.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const button = (label: string, className = 'pg-btn'): HTMLButtonElement => { const node = make('button', className, label); node.type = 'button'; return node; };
  const gate = make('div', 'pg-chat-gate');
  const page = make('div', 'pg-chat-account');
  const tab = button('Account', 'pg-chat-tab');
  tab.dataset.tab = 'account';
  tab.addEventListener('click', hooks.showAccount);
  let drawn = '';
  let busy: AuthProvider | null = null;
  /** The provider the reader picked, while the terms are shown before the trip to it. */
  let picked: AuthProvider | null = null;
  const redraw = () => { drawn = ''; hooks.onChange(); };
  /** Leave for the provider. With `choices`, the terms were just agreed to. */
  const leave = (provider: AuthProvider, choices?: { shareText: boolean }) => {
    busy = provider;
    redraw();
    hooks.beforeLeave?.();
    const done = () => { busy = null; picked = null; redraw(); };
    auth.signIn(provider, choices).then(done, done);
  };

  /** The two provider buttons. While one is asked, both wait. */
  function providers(): HTMLElement {
    const box = make('div', 'pg-chat-providers');
    for (const provider of ['github', 'google'] as const) {
      const pick = button(`Continue with ${PROVIDER_NAME[provider]}`, provider === 'github' ? 'pg-btn pg-btn-primary pg-chat-provider' : 'pg-btn pg-chat-provider');
      pick.dataset.provider = provider;
      pick.disabled = busy !== null;
      if (busy === provider) pick.dataset.busy = '';
      pick.addEventListener('click', () => {
        // Someone whose session ended agreed before: straight to the provider. Anyone else reads the terms first.
        if (auth.state().status === 'expired') leave(provider);
        else { picked = provider; redraw(); }
      });
      box.append(pick);
    }
    return box;
  }

  function check(label: string, hint: string, checked: boolean, name: string): { row: HTMLElement; box: HTMLInputElement; hint: HTMLElement } {
    const row = make('label', 'pg-chat-check');
    const box = make('input', '');
    box.type = 'checkbox';
    box.checked = checked;
    box.dataset.check = name;
    const words = make('span', '');
    const small = make('small', '', hint);
    words.append(doc.createTextNode(label), small);
    row.append(box, words);
    return { row, box, hint: small };
  }

  function signInCard(again: boolean, reason?: AuthReason): HTMLElement {
    const text = again ? ACCOUNT_TEXT.again : ACCOUNT_TEXT.signIn;
    const card = make('div', 'pg-chat-card pg-chat-signin');
    card.dataset.card = again ? 'sign-in-again' : 'sign-in';
    card.append(make('strong', '', text.title), make('p', '', text.body), providers());
    if (reason) { const sorry = make('p', 'pg-chat-signin-failed', ACCOUNT_TEXT.reasons[reason] ?? ACCOUNT_TEXT.failed); sorry.setAttribute('role', 'alert'); sorry.dataset.reason = reason; card.append(sorry); }
    if (!again) card.append(make('p', '', ACCOUNT_TEXT.signIn.terms));
    return card;
  }

  function drawGate(state: AuthState): void {
    gate.replaceChildren();
    if (state.status === 'signed_out' && picked) {
      gate.append(...terms({ before: picked }));
    } else if (state.status === 'signed_out') {
      const about = make('div', 'pg-chat-about');
      const outside = make('p', '', `${ACCOUNT_TEXT.outside} `);
      if (hooks.connectOutside) {
        const link = button(ACCOUNT_TEXT.outsideLink, 'pg-chat-link');
        link.addEventListener('click', hooks.connectOutside);
        outside.append(link, doc.createTextNode('.'));
      }
      about.append(make('p', '', ACCOUNT_TEXT.sent), make('p', '', ACCOUNT_TEXT.kept));
      if (hooks.connectOutside) about.append(outside);
      gate.append(signInCard(false, state.reason), about);
    } else if (state.status === 'expired') {
      gate.append(signInCard(true));
    } else if (state.status === 'consent') {
      gate.append(...terms({ again: state.problem }));
    }
  }

  /** The terms. `before`: a first sign-in, shown before the trip to that
   *  provider, with the choice about message text. `again`: an account on an
   *  earlier policy; its choice about message text stands, so it is not asked. */
  function terms(mode: { before: AuthProvider } | { again: AuthProblem | undefined }): HTMLElement[] {
    const text = ACCOUNT_TEXT.consent;
    const first = 'before' in mode;
    const told = make('div', 'pg-chat-told');
    told.append(make('strong', '', text.sentTitle), make('p', '', ACCOUNT_TEXT.sent), make('strong', '', text.keptTitle), make('p', '', ACCOUNT_TEXT.kept));
    const agree = check(text.agree, text.agreeHint, false, 'agree');
    const share = check(text.share, text.shareHint, false, 'share');
    const start = button(first ? `Continue with ${PROVIDER_NAME[mode.before]}` : text.start, 'pg-btn pg-btn-primary');
    start.dataset.action = 'start';
    start.disabled = true;
    if (busy !== null) start.dataset.busy = '';
    const cancel = button(first ? text.cancelBefore : text.cancel);
    cancel.dataset.action = 'cancel-sign-in';
    cancel.disabled = busy !== null;
    const row = make('div', 'pg-chat-row');
    row.append(start, cancel);
    agree.box.addEventListener('change', () => { start.disabled = !agree.box.checked || busy !== null; });
    start.addEventListener('click', () => {
      if (!agree.box.checked) return;
      if (first) leave(mode.before, { shareText: share.box.checked }); else auth.accept();
    });
    cancel.addEventListener('click', () => { if (first) { picked = null; redraw(); } else auth.signOut(); });
    const nodes: HTMLElement[] = [make('h4', '', first ? text.title : text.again), told, agree.row];
    if (first) nodes.push(share.row);
    nodes.push(row);
    if (!first && mode.again) nodes.push(problemLine(mode.again));
    return nodes;
  }

  function problemLine(problem: AuthProblem): HTMLElement {
    const line = make('p', 'pg-chat-signin-failed', ACCOUNT_TEXT.problems[problem]);
    line.setAttribute('role', 'alert');
    line.dataset.problem = problem;
    return line;
  }

  function drawPage(state: AuthState): void {
    page.replaceChildren();
    if (state.status !== 'signed_in') return;
    const text = ACCOUNT_TEXT.account;
    const who = make('div', 'pg-chat-who');
    const out = button(text.signOut);
    out.dataset.action = 'sign-out';
    out.addEventListener('click', () => { auth.signOut(); hooks.showChat(); });
    who.append(make('span', 'pg-chat-avatar'), make('strong', '', state.user.name), out);
    const facts = make('dl', 'pg-chat-facts');
    for (const [name, value] of [['Email', state.user.email], ['Sign-in', state.user.providers.map((provider) => PROVIDER_NAME[provider]).join(' · ')], ['Plan', state.user.plan]]) facts.append(make('dt', '', name), make('dd', '', value));
    const share = check(text.share, state.shareText ? text.shareOn : text.shareOff, state.shareText, 'share');
    share.box.addEventListener('change', () => auth.setShareText(share.box.checked));
    const account = make('section', 'pg-chat-section');
    const usage = auth.usage();
    if (usage) {
      const lines = describeUsage(usage, Date.now());
      for (const [name, value, key] of [['Today', lines.today, 'today'], ['This month', lines.month, 'month']] as const) {
        const told = make('dd', '', value);
        told.dataset.usage = key;
        facts.append(make('dt', '', name), told);
      }
    }
    account.append(make('h4', 'pg-side-title', 'Account'), who, facts);
    const privacy = make('section', 'pg-chat-section');
    privacy.append(make('h4', 'pg-side-title', 'Privacy'), make('p', '', ACCOUNT_TEXT.kept), share.row);
    if (state.problem) privacy.append(problemLine(state.problem));
    page.append(account, privacy);
    if (auth.standIn) page.append(make('p', 'pg-chat-standin', auth.standIn));
  }

  const sync = (): { placeholder: string; foot: string } | null => {
    const state = auth.state();
    // A provider picked while signed out is forgotten once that is no longer the state.
    if (state.status !== 'signed_out') picked = null;
    const key = `${JSON.stringify(state)}|${busy ?? ''}|${picked ?? ''}|${JSON.stringify(auth.usage())}`;
    if (key !== drawn) {
      // Drawn again only when what it says changes: a box replaced under the pointer loses its tick.
      drawn = key;
      drawGate(state);
      drawPage(state);
      gate.hidden = !(state.status === 'signed_out' || state.status === 'expired' || state.status === 'consent');
      tab.hidden = state.status !== 'signed_in';
    }
    return describeLock(state);
  };
  const off = auth.onChange(() => hooks.onChange());
  return { gate, page, tab, sync, destroy: () => { off(); gate.remove(); page.remove(); tab.remove(); } };
}
