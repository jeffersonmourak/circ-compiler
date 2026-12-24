// The panel's sign-in, consent and account screens, drawn from an `Auth`.
// None of it is in the transcript: it is the reader's standing with the
// service, not part of a chat, so nothing here is stored with one.
import type { Auth, AuthProvider, AuthState } from './auth.ts';

/** What the screens say. The numbers and the provider are the service's promises, written once here. */
export const ACCOUNT_TEXT = {
  signIn: { title: 'Sign in to start', body: 'Free, 30 messages a day.', terms: 'By continuing you agree to the Terms and the Privacy policy.' },
  again: { title: 'Sign in again to continue', body: 'Your session ended. This chat and your message are kept in this tab.' },
  sent: 'Your messages and the files the agent reads are sent to Anthropic, the model provider.',
  kept: 'circ’s server keeps your email, your sign-in id and usage counts. It stores no prompts, replies or project source.',
  outside: 'Rather use your own agent?',
  outsideLink: 'Connect an outside agent',
  consent: { title: 'Before you start', sentTitle: 'Sent to the model provider', keptTitle: 'Kept by circ', agree: 'I agree to the Terms and the Privacy policy', agreeHint: 'Needed to use the agent.', share: 'Share my message text to improve the agent', shareHint: 'Optional. You can change it later under Account.', start: 'Start', cancel: 'Cancel and sign out' },
  account: { share: 'Share my message text to improve the agent', shareOff: 'Off: only token counts, tool names and outcomes are recorded.', shareOn: 'On: the text of your messages is recorded too.', signOut: 'Sign out' },
  /** While the page asks the service who is signed in. Nothing can be sent until it answers. */
  checking: { line: 'Checking whether you are signed in…', placeholder: 'Checking sign-in…', foot: 'checking sign-in' },
  standIn: 'This is a stand-in. No account exists and nothing here is sent anywhere.',
  failed: 'The sign-in did not finish. Try again.',
};

export const PROVIDER_NAME: Record<AuthProvider, string> = { github: 'GitHub', google: 'Google' };

/** What the composer and the footer say while the reader may not send. Null when they may. */
export function describeLock(state: AuthState): { placeholder: string; foot: string } | null {
  if (state.status === 'signed_out') return { placeholder: 'Sign in to ask…', foot: 'not signed in' };
  if (state.status === 'expired') return { placeholder: 'Sign in again to ask…', foot: 'not signed in' };
  if (state.status === 'consent') return { placeholder: 'Agree to start…', foot: 'not started' };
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

export function mountAccount(doc: Document, auth: Auth, hooks: { showChat(): void; showAccount(): void; onChange(): void; connectOutside: (() => void) | null }): AccountView {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => { const node = doc.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const button = (label: string, className = 'pg-btn'): HTMLButtonElement => { const node = make('button', className, label); node.type = 'button'; return node; };
  const gate = make('div', 'pg-chat-gate');
  const page = make('div', 'pg-chat-account');
  const tab = button('Account', 'pg-chat-tab');
  tab.dataset.tab = 'account';
  tab.addEventListener('click', hooks.showAccount);
  let drawn = '';
  let failed = false;
  let busy: AuthProvider | null = null;

  /** The two provider buttons. While one is asked, both wait. */
  function providers(): HTMLElement {
    const box = make('div', 'pg-chat-providers');
    for (const provider of ['github', 'google'] as const) {
      const pick = button(`Continue with ${PROVIDER_NAME[provider]}`, provider === 'github' ? 'pg-btn pg-btn-primary pg-chat-provider' : 'pg-btn pg-chat-provider');
      pick.dataset.provider = provider;
      pick.disabled = busy !== null;
      if (busy === provider) pick.dataset.busy = '';
      pick.addEventListener('click', () => {
        busy = provider;
        failed = false;
        drawn = '';
        hooks.onChange();
        auth.signIn(provider).then(() => { busy = null; drawn = ''; hooks.onChange(); }, () => { busy = null; failed = true; drawn = ''; hooks.onChange(); });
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

  function signInCard(again: boolean): HTMLElement {
    const text = again ? ACCOUNT_TEXT.again : ACCOUNT_TEXT.signIn;
    const card = make('div', 'pg-chat-card pg-chat-signin');
    card.dataset.card = again ? 'sign-in-again' : 'sign-in';
    card.append(make('strong', '', text.title), make('p', '', text.body), providers());
    if (failed) { const sorry = make('p', 'pg-chat-signin-failed', ACCOUNT_TEXT.failed); sorry.setAttribute('role', 'alert'); card.append(sorry); }
    if (!again) card.append(make('p', '', ACCOUNT_TEXT.signIn.terms));
    return card;
  }

  function drawGate(state: AuthState): void {
    gate.replaceChildren();
    if (state.status === 'signed_out') {
      const about = make('div', 'pg-chat-about');
      const outside = make('p', '', `${ACCOUNT_TEXT.outside} `);
      if (hooks.connectOutside) {
        const link = button(ACCOUNT_TEXT.outsideLink, 'pg-chat-link');
        link.addEventListener('click', hooks.connectOutside);
        outside.append(link, doc.createTextNode('.'));
      }
      about.append(make('p', '', ACCOUNT_TEXT.sent), make('p', '', ACCOUNT_TEXT.kept));
      if (hooks.connectOutside) about.append(outside);
      gate.append(signInCard(false), about);
    } else if (state.status === 'expired') {
      gate.append(signInCard(true));
    } else if (state.status === 'consent') {
      const text = ACCOUNT_TEXT.consent;
      const told = make('div', 'pg-chat-told');
      told.append(make('strong', '', text.sentTitle), make('p', '', ACCOUNT_TEXT.sent), make('strong', '', text.keptTitle), make('p', '', ACCOUNT_TEXT.kept));
      const agree = check(text.agree, text.agreeHint, false, 'agree');
      const share = check(text.share, text.shareHint, false, 'share');
      const start = button(text.start, 'pg-btn pg-btn-primary');
      start.dataset.action = 'start';
      start.disabled = true;
      const cancel = button(text.cancel);
      cancel.dataset.action = 'cancel-sign-in';
      const row = make('div', 'pg-chat-row');
      row.append(start, cancel);
      agree.box.addEventListener('change', () => { start.disabled = !agree.box.checked; });
      start.addEventListener('click', () => { if (agree.box.checked) auth.accept({ shareText: share.box.checked }); });
      cancel.addEventListener('click', () => auth.signOut());
      gate.append(make('h4', '', text.title), told, agree.row, share.row, row);
    }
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
    account.append(make('h4', 'pg-side-title', 'Account'), who, facts);
    const privacy = make('section', 'pg-chat-section');
    privacy.append(make('h4', 'pg-side-title', 'Privacy'), make('p', '', ACCOUNT_TEXT.kept), share.row);
    page.append(account, privacy, make('p', 'pg-chat-standin', ACCOUNT_TEXT.standIn));
  }

  const sync = (): { placeholder: string; foot: string } | null => {
    const state = auth.state();
    const key = `${JSON.stringify(state)}|${busy ?? ''}|${failed}`;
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
  const off = auth.onChange(() => { failed = false; hooks.onChange(); });
  return { gate, page, tab, sync, destroy: () => { off(); gate.remove(); page.remove(); tab.remove(); } };
}
