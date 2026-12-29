// The panel's sign-in, consent and account screens, drawn from an `Auth`.
// None of it is in the transcript: it is the reader's standing with the
// service, not part of a chat, so nothing here is stored with one.
import { FREE_DAILY_MESSAGES, POLICY_VERSION } from './account-protocol.ts';
import type { Auth, AuthProblem, AuthProvider, AuthReason, AuthState, AuthUsage } from './auth.ts';
import { SUSPENDED_TEXT, describeDay, describeWait } from './states.ts';

/** What the screens say. The numbers and the provider are the service's promises, written once here. */
/** How far back the service's backups reach, in days: `snapshot.retention` in its litestream.yml. The account page and the privacy policy quote it. */
export const BACKUP_DAYS = 7;

export const ACCOUNT_TEXT = {
  signIn: { title: 'Sign in to start', body: `Free, ${FREE_DAILY_MESSAGES} messages a day.`, terms: 'By continuing you agree to the Terms and the Privacy policy.' },
  again: { title: 'Sign in again to continue', body: 'Your session ended. This chat and your message are kept in this tab.' },
  sent: 'Your messages and the files the agent reads are sent to Anthropic, the model provider.',
  kept: `circ’s server keeps your email, your sign-in id and usage counts. It stores no prompts, replies or project source. Its backups reach back about ${BACKUP_DAYS} days.`,
  consent: { title: 'Before you start', again: 'The privacy policy changed', cancelBefore: 'Cancel', sentTitle: 'Sent to the model provider', keptTitle: 'Kept by circ', agree: 'I agree to the Terms and the Privacy policy', agreeHint: 'Needed to use the agent.', start: 'Start', cancel: 'Cancel and sign out' },
  account: { signOut: 'Sign out' },
  legal: { terms: 'Terms of use', privacy: 'Privacy policy', version: (version: string) => `version ${version}` },
  /** What analytics hold. The name is a keyed hash of the account's id: PostHog cannot turn it back, and once the account is deleted neither can circ. */
  analytics: 'Analytics, kept with PostHog, hold counts and outcomes only: tokens, tool names and how each call ended. Never the text of a message. They are filed under a name that cannot be traced to your account without circ’s own key, and they remain after an account is deleted.',
  /** Export and delete, on the account page. */
  data: {
    title: 'Your data',
    about: 'Download everything circ’s server holds about your account, or delete the account.',
    export: 'Download my data',
    exporting: 'Preparing…',
    remove: 'Delete my account…',
    confirmTitle: 'Delete your account?',
    removedTitle: 'Removed from circ’s server, at once',
    removed: [
      'Your account: your email, your name and the GitHub and Google sign-ins linked to it.',
      'Every session. You are signed out on every device.',
      'Your usage records: the token counts, costs and daily counts of your messages.',
      'Your agreement to the privacy policy.',
    ],
    keptTitle: 'Kept',
    /** `until` is the day the month's allowance starts again, or null when the page does not know it. */
    kept: (until: string | null, suspended = false): string[] => [
      ...(suspended ? [SUSPENDED_TEXT.kept] : []),
      `What you used this month and today, as three numbers under a keyed hash, with no email, name or id. They are kept until ${until ?? 'the monthly allowance renews'}; if you sign up again before then, the new account starts from them.`,
      'Totals across all accounts. They name nobody.',
      `Backups of the database made before now, for about ${BACKUP_DAYS} days. After that the account cannot be restored from them.`,
      'Analytics events already sent to PostHog. They hold counts and outcomes only, never the text of a message, under a name that can no longer be traced to you once the account and its backups are gone.',
      'Chats and projects in this browser. They were never on circ’s server; clear them here if you want them gone.',
    ],
    final: 'This cannot be undone.',
    confirm: 'Delete my account',
    deleting: 'Deleting…',
    cancel: 'Keep my account',
    deleted: 'Your account was deleted.',
  },
  /** While the page asks the service who is signed in. Nothing can be sent until it answers. `line` is what the panel says in place of the sign-in card. */
  checking: { line: 'Checking whether you are signed in…', placeholder: 'Checking sign-in…', foot: 'checking sign-in' },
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
    consent: 'Your agreement was not saved. Try again.',
    export: 'Your data could not be fetched. Try again.',
    delete: 'Your account was not deleted. Nothing was removed. Try again.',
  } satisfies Record<AuthProblem, string>,
  failed: 'The sign-in did not finish. Try again.',
};

export const PROVIDER_NAME: Record<AuthProvider, string> = { github: 'GitHub', google: 'Google' };

/** What the composer and the footer say while the reader may not send. Null when they may. */
/** Below this many messages left today, the footer warns and says when the count starts again. */
export const LOW_LEFT = 5;
export const isLow = (usage: AuthUsage): boolean => usage.today.left < LOW_LEFT;

/** "27 left today", and once few are left, when the count starts again. */
export function describeLeft(usage: AuthUsage, now: number): string {
  const resets = Date.parse(usage.today.resetsAt);
  if (!isLow(usage) || !Number.isFinite(resets) || resets <= now) return `${usage.today.left} left today`;
  return `${usage.today.left} left today · resets in ${describeWait(resets - now)}`;
}

/** The two lines of the account page: today's messages and the month's allowance. */
export function describeUsage(usage: AuthUsage, now: number): { today: string; month: string } {
  const day = Date.parse(usage.today.resetsAt);
  const month = Date.parse(usage.month.resetsAt);
  const share = Math.round(usage.month.used * 100);
  return {
    today: `${usage.today.left} of ${usage.today.limit} messages left${Number.isFinite(day) && day > now ? ` · resets in ${describeWait(day - now)}` : ''}`,
    // Anything used shows as at least 1%, and only an allowance used up shows as 100%.
    month: `${usage.month.used > 0 && share === 0 ? 1 : usage.month.used < 1 && share === 100 ? 99 : share}% used this month${Number.isFinite(month) ? ` · resets on ${describeDay(month)}` : ''}`,
  };
}

export function describeLock(state: AuthState): { placeholder: string; foot: string } | null {
  if (state.status === 'signed_out') return { placeholder: 'Sign in to ask…', foot: 'not signed in' };
  if (state.status === 'expired') return { placeholder: 'Sign in again to ask…', foot: 'not signed in' };
  if (state.status === 'consent') return { placeholder: 'Agree to start…', foot: 'not started' };
  if (state.status === 'checking') return { placeholder: ACCOUNT_TEXT.checking.placeholder, foot: ACCOUNT_TEXT.checking.foot };
  if (state.status === 'signed_in' && state.suspended) return { placeholder: SUSPENDED_TEXT.placeholder, foot: SUSPENDED_TEXT.foot };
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
export function mountAccount(doc: Document, auth: Auth, hooks: { showChat(): void; showAccount(): void; onChange(): void; beforeLeave?: () => void; legal?: { terms: string; privacy: string } | null }): AccountView {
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
  /** Leave for the provider. */
  const leave = (provider: AuthProvider) => {
    busy = provider;
    redraw();
    hooks.beforeLeave?.();
    const done = () => { busy = null; picked = null; redraw(); };
    auth.signIn(provider).then(done, done);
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

  /** The two texts and their version, as links that open beside the playground: a reader half-way through a message loses nothing. */
  function legalLine(): HTMLElement | null {
    if (!hooks.legal) return null;
    const line = make('p', 'pg-chat-legal');
    line.dataset.legal = POLICY_VERSION;
    const link = (label: string, href: string, name: string) => { const a = make('a', '', label); a.href = href; a.target = '_blank'; a.rel = 'noopener'; a.dataset.legalLink = name; return a; };
    line.append(link(ACCOUNT_TEXT.legal.terms, hooks.legal.terms, 'terms'), doc.createTextNode(' · '), link(ACCOUNT_TEXT.legal.privacy, hooks.legal.privacy, 'privacy'), doc.createTextNode(` · ${ACCOUNT_TEXT.legal.version(POLICY_VERSION)}`));
    return line;
  }

  function signInCard(again: boolean, reason?: AuthReason, deleted = false): HTMLElement {
    const text = again ? ACCOUNT_TEXT.again : ACCOUNT_TEXT.signIn;
    const card = make('div', 'pg-chat-card pg-chat-signin');
    card.dataset.card = again ? 'sign-in-again' : 'sign-in';
    card.append(make('strong', '', text.title));
    // What just happened comes first, above the way in.
    if (deleted) { const gone = make('p', 'pg-chat-line', ACCOUNT_TEXT.data.deleted); gone.setAttribute('role', 'status'); gone.dataset.notice = 'deleted'; gone.dataset.tone = 'ok'; card.append(gone); }
    if (reason) { const sorry = make('p', 'pg-chat-line pg-chat-signin-failed', ACCOUNT_TEXT.reasons[reason] ?? ACCOUNT_TEXT.failed); sorry.setAttribute('role', 'alert'); sorry.dataset.reason = reason; sorry.dataset.tone = 'warn'; card.append(sorry); }
    card.append(make('p', '', text.body), providers());
    if (!again) card.append(make('p', '', ACCOUNT_TEXT.signIn.terms));
    return card;
  }

  function drawGate(state: AuthState): void {
    gate.replaceChildren();
    if (state.status === 'signed_out' && picked) {
      gate.append(...terms({ before: picked }));
    } else if (state.status === 'signed_out') {
      const about = make('div', 'pg-chat-about');
      about.append(make('p', '', ACCOUNT_TEXT.sent), make('p', '', ACCOUNT_TEXT.kept));
      gate.append(signInCard(false, state.reason, state.deleted === true), about);
    } else if (state.status === 'expired') {
      gate.append(signInCard(true));
    } else if (state.status === 'consent') {
      gate.append(...terms({ again: state.problem }));
    } else if (state.status === 'checking') {
      const line = make('p', 'pg-chat-checking', ACCOUNT_TEXT.checking.line);
      line.setAttribute('role', 'status');
      line.dataset.state = 'checking';
      gate.append(line);
    }
  }

  /** The terms. `before`: a first sign-in, shown before the trip to that
   *  provider. `again`: an account on an earlier policy. */
  function terms(mode: { before: AuthProvider } | { again: AuthProblem | undefined }): HTMLElement[] {
    const text = ACCOUNT_TEXT.consent;
    const first = 'before' in mode;
    const told = make('div', 'pg-chat-told');
    told.append(make('strong', '', text.sentTitle), make('p', '', ACCOUNT_TEXT.sent), make('strong', '', text.keptTitle), make('p', '', ACCOUNT_TEXT.kept), make('p', '', ACCOUNT_TEXT.analytics));
    const legal = legalLine();
    if (legal) told.append(legal);
    const agree = check(text.agree, text.agreeHint, false, 'agree');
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
      if (first) leave(mode.before); else auth.accept();
    });
    cancel.addEventListener('click', () => { if (first) { picked = null; redraw(); } else auth.signOut(); });
    const nodes: HTMLElement[] = [make('h4', '', first ? text.title : text.again), told, agree.row];
    nodes.push(row);
    if (!first && mode.again) nodes.push(problemLine(mode.again));
    return nodes;
  }

  /** Whether the question "delete your account?" is open, and whether a request is on its way. */
  let confirming = false;
  let working: 'export' | 'delete' | null = null;

  /** Hand the reader a file. */
  function download(file: { name: string; text: string }): void {
    const view = doc.defaultView;
    if (!view) return;
    const address = view.URL.createObjectURL(new view.Blob([file.text], { type: 'application/json' }));
    const link = doc.createElement('a');
    link.href = address;
    link.download = file.name;
    link.hidden = true;
    doc.body.append(link);
    link.click();
    link.remove();
    view.setTimeout(() => view.URL.revokeObjectURL(address), 1000);
  }

  /** The "Your data" section: the two buttons, or the question that deleting asks first. */
  function dataSection(until: string | null, problem: AuthProblem | undefined, suspended: boolean): HTMLElement {
    const text = ACCOUNT_TEXT.data;
    const section = make('section', 'pg-chat-section');
    section.dataset.section = 'data';
    const done = () => { working = null; redraw(); };
    if (!confirming) {
      const save = button(working === 'export' ? text.exporting : text.export);
      save.dataset.action = 'export';
      save.disabled = working !== null;
      save.addEventListener('click', () => {
        working = 'export';
        redraw();
        auth.exportData().then((file) => { if (file) download(file); }).then(done, done);
      });
      const remove = button(text.remove);
      remove.dataset.action = 'delete';
      remove.disabled = working !== null;
      remove.addEventListener('click', () => { confirming = true; redraw(); });
      const row = make('div', 'pg-chat-row');
      row.append(save, remove);
      section.append(make('h4', 'pg-side-title', text.title), make('p', '', text.about), row);
      if (problem === 'export' || problem === 'delete') section.append(problemLine(problem));
      return section;
    }
    section.dataset.confirm = 'delete';
    section.setAttribute('role', 'group');
    section.setAttribute('aria-label', text.confirmTitle);
    const list = (items: string[], kind: string) => {
      const ul = make('ul', '');
      ul.dataset.list = kind;
      for (const item of items) ul.append(make('li', '', item));
      return ul;
    };
    const yes = button(working === 'delete' ? text.deleting : text.confirm);
    yes.dataset.action = 'confirm-delete';
    yes.disabled = working !== null;
    yes.addEventListener('click', () => {
      working = 'delete';
      redraw();
      // Deleted or not, the question closes: the card that follows, or the problem line, says which.
      const after = () => { confirming = false; done(); };
      auth.deleteAccount().then(after, after);
    });
    const no = button(text.cancel);
    no.dataset.action = 'cancel-delete';
    no.disabled = working !== null;
    no.addEventListener('click', () => { confirming = false; redraw(); });
    const row = make('div', 'pg-chat-row');
    row.append(no, yes);
    // The last word and the two answers stay in view under the lists, however long those are.
    const foot = make('div', 'pg-chat-confirm-foot');
    const final = make('p', 'pg-chat-line', text.final);
    final.dataset.tone = 'danger';
    foot.append(final, row);
    section.append(make('h4', 'pg-chat-confirm-title', text.confirmTitle), make('strong', '', text.removedTitle), list(text.removed, 'removed'), make('strong', '', text.keptTitle), list(text.kept(until, suspended), 'kept'), foot);
    return section;
  }

  function problemLine(problem: AuthProblem): HTMLElement {
    const line = make('p', 'pg-chat-line pg-chat-signin-failed', ACCOUNT_TEXT.problems[problem]);
    line.setAttribute('role', 'alert');
    line.dataset.problem = problem;
    line.dataset.tone = 'danger';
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
    const account = make('section', 'pg-chat-section');
    const usage = auth.usage();
    if (usage) {
      const lines = describeUsage(usage, Date.now());
      for (const [name, value, key] of [['Today', lines.today, 'today'], ['This month', lines.month, 'month']] as const) {
        const told = make('dd', '', value);
        told.dataset.usage = key;
        // The same number as a bar: the part used, of the day's messages or of the month's allowance.
        const used = key === 'today' ? (usage.today.limit > 0 ? 1 - usage.today.left / usage.today.limit : 1) : usage.month.used;
        const meter = make('span', 'pg-chat-meter');
        meter.setAttribute('aria-hidden', 'true');
        meter.style.setProperty('--used', `${Math.round(Math.min(1, Math.max(0, used)) * 100)}%`);
        if (key === 'today' && isLow(usage)) told.dataset.low = '';
        told.append(meter);
        facts.append(make('dt', '', name), told);
      }
    }
    account.append(make('h4', 'pg-side-title', 'Account'), who, facts);
    if (state.suspended) {
      // The same words as before, as a notice: its title, what it means, then what is still open and where to write.
      const notice = make('p', 'pg-chat-notice');
      notice.setAttribute('role', 'alert');
      notice.append(make('strong', '', SUSPENDED_TEXT.title), doc.createTextNode(` ${SUSPENDED_TEXT.what} `), make('span', '', SUSPENDED_TEXT.still), doc.createTextNode(' '), make('span', '', SUSPENDED_TEXT.appeal));
      notice.dataset.notice = 'suspended';
      account.append(notice);
    }
    const privacy = make('section', 'pg-chat-section');
    account.dataset.section = 'account';
    privacy.dataset.section = 'privacy';
    privacy.append(make('h4', 'pg-side-title', 'Privacy'), make('p', '', ACCOUNT_TEXT.kept), make('p', '', ACCOUNT_TEXT.analytics));
    const legal = legalLine();
    if (legal) privacy.append(legal);
    if (state.problem === 'sign_out' || state.problem === 'consent') privacy.append(problemLine(state.problem));
    const monthEnd = usage ? Date.parse(usage.month.resetsAt) : Number.NaN;
    const data = dataSection(Number.isFinite(monthEnd) ? describeDay(monthEnd) : null, state.problem, state.suspended === true);
    // The question about deleting takes the whole tab: nothing else competes with what it lists.
    if (confirming) { page.dataset.confirm = 'delete'; page.append(data); } else { delete page.dataset.confirm; page.append(account, privacy, data); }
    if (auth.standIn) page.append(make('p', 'pg-chat-standin', auth.standIn));
  }

  const sync = (): { placeholder: string; foot: string } | null => {
    const state = auth.state();
    // A provider picked while signed out is forgotten once that is no longer the state.
    if (state.status !== 'signed_out') picked = null;
    // The question about deleting is asked of someone signed in, and does not outlive that.
    if (state.status !== 'signed_in') { confirming = false; working = null; }
    const key = `${JSON.stringify(state)}|${busy ?? ''}|${picked ?? ''}|${JSON.stringify(auth.usage())}|${confirming}|${working ?? ''}`;
    if (key !== drawn) {
      // Drawn again only when what it says changes: a box replaced under the pointer loses its tick.
      drawn = key;
      drawGate(state);
      drawPage(state);
      gate.hidden = !(state.status === 'signed_out' || state.status === 'expired' || state.status === 'consent' || state.status === 'checking');
      tab.hidden = state.status !== 'signed_in';
    }
    return describeLock(state);
  };
  const off = auth.onChange(() => hooks.onChange());
  return { gate, page, tab, sync, destroy: () => { off(); gate.remove(); page.remove(); tab.remove(); } };
}
