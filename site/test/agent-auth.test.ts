import { describe, expect, test } from 'bun:test';
import { STAND_IN_KEY, createStandInAuth, readStandIn } from '../src/scripts/agent/auth.ts';

const memory = () => {
  const held = new Map<string, string>();
  return { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => { held.set(key, value); }, held };
};

describe('the stand-in for sign-in', () => {
  test('is off until it is enabled, and the panel asks for nothing', () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    expect(auth.state()).toEqual({ status: 'off' });
    auth.enable();
    expect(auth.state()).toEqual({ status: 'signed_out' });
    auth.enable(false);
    expect(auth.state()).toEqual({ status: 'off' });
  });

  test('a first sign-in is made with the terms already agreed to', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    let told = 0;
    auth.onChange(() => { told += 1; });
    await auth.signIn('github');
    expect(auth.state()).toMatchObject({ status: 'signed_in', user: { email: 'ada@example.org', providers: ['github'] } });
    expect(told).toBe(1);
    expect(auth.standIn).toBe('This is a stand-in. No account exists and nothing here is sent anywhere.');
  });

  test('a policy that changed asks for the agreement again, and only of someone signed in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.needConsent();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github');
    auth.needConsent();
    expect(auth.state().status).toBe('consent');
    auth.accept();
    expect(auth.state()).toMatchObject({ status: 'signed_in' });
  });

  test('agreeing does nothing unless the terms are being asked', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.accept();
    expect(auth.state()).toEqual({ status: 'signed_out' });
  });

  test('a session that ends keeps the agreement: signing in again goes straight back', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.expire();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github');
    auth.expire();
    expect(auth.state()).toEqual({ status: 'expired' });
    await auth.signIn('google');
    expect(auth.state()).toMatchObject({ status: 'signed_in', user: { providers: ['google'] } });
  });

  test('a provider that turns the reader away leaves them signed out with the reason, once', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.failNext();
    await auth.signIn('github');
    expect(auth.state()).toEqual({ status: 'signed_out', reason: 'provider' });
    // The reason is not stored: another visit starts clean.
    await auth.signIn('github');
    expect(auth.state().status).toBe('signed_in');
    auth.signOut();
    expect(auth.state()).toEqual({ status: 'signed_out' });
  });

  test('where the reader had got to survives a reload, and reset forgets it', async () => {
    const storage = memory();
    const first = createStandInAuth({ storage, wait: 0 });
    first.enable();
    await first.signIn('github');
    const second = createStandInAuth({ storage, wait: 0 });
    expect(second.state()).toMatchObject({ status: 'signed_in' });
    second.reset();
    expect(createStandInAuth({ storage, wait: 0 }).state()).toEqual({ status: 'signed_out' });
    expect(storage.held.has(STAND_IN_KEY)).toBe(true);
  });

  test('a stored record this code does not understand starts over', () => {
    expect(readStandIn('not json')).toMatchObject({ on: false, status: 'signed_out' });
    expect(readStandIn(JSON.stringify({ on: true, status: 'signed_in', provider: 'nope' }))).toMatchObject({ on: true, status: 'signed_out', provider: null });
    expect(readStandIn(JSON.stringify({ on: 'yes', status: 'admin' }))).toMatchObject({ on: false, status: 'signed_out' });
  });
});

describe('what is left', () => {
  const usage = (left: number, used = 0.031) => ({ today: { left, limit: 30, resetsAt: '2026-12-25T00:00:00.000Z' }, month: { used, resetsAt: '2027-01-01T00:00:00.000Z' } });
  const NOON = Date.parse('2026-12-24T12:00:00Z');

  test('the footer counts down, and says when the count starts again once fewer than five are left', async () => {
    const { describeLeft, isLow } = await import('../src/scripts/agent/account.ts');
    expect(describeLeft(usage(27), NOON)).toBe('27 left today');
    expect(describeLeft(usage(5), NOON)).toBe('5 left today');
    expect(describeLeft(usage(4), NOON)).toBe('4 left today · resets in 12 h 0 min');
    expect(describeLeft(usage(1), NOON)).toBe('1 left today · resets in 12 h 0 min');
    expect(isLow(usage(5))).toBe(false);
    expect(isLow(usage(4))).toBe(true);
    expect(describeLeft(usage(0), NOON)).toBe('0 left today · resets in 12 h 0 min');
    // A reset time already past, or unreadable, is not counted down to.
    expect(describeLeft(usage(0), Date.parse('2026-12-25T00:00:01Z'))).toBe('0 left today');
    expect(describeLeft({ ...usage(0), today: { left: 0, limit: 30, resetsAt: 'soon' } }, NOON)).toBe('0 left today');
  });

  test('the account page gives the day and the month, each with its reset', async () => {
    const { describeUsage } = await import('../src/scripts/agent/account.ts');
    expect(describeUsage(usage(27), NOON)).toEqual({ today: '27 of 30 messages left · resets in 12 h 0 min', month: '3% used this month · resets on Jan 1' });
    // A little is never shown as nothing, and nearly all is never shown as all.
    expect(describeUsage(usage(27, 0.001), NOON).month).toStartWith('1% ');
    expect(describeUsage(usage(27, 0.999), NOON).month).toStartWith('99% ');
    expect(describeUsage(usage(27, 0), NOON).month).toStartWith('0% ');
    expect(describeUsage(usage(0, 1), NOON).month).toStartWith('100% ');
  });

  test('the stand-in has a count only for someone signed in, and it can be set', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    expect(auth.usage()).toBeNull();
    auth.enable();
    expect(auth.usage()).toBeNull();
    await auth.signIn('github');
    expect(auth.usage()).toMatchObject({ today: { left: 30, limit: 30 }, month: { used: 0 } });
    let told = 0;
    auth.onChange(() => { told += 1; });
    auth.setLeft(0);
    expect(auth.usage()?.today.left).toBe(0);
    expect(told).toBe(1);
    await auth.refresh();
  });
});

describe('the two states only a hook reaches, on the stand-in', () => {
  test('checking: nothing can be sent and there is no count, until it is lifted; the state under it is kept', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    await auth.signIn('github');
    let told = 0;
    auth.onChange(() => { told += 1; });
    auth.checking();
    expect(auth.state()).toEqual({ status: 'checking' });
    expect(auth.usage()).toBeNull();
    auth.checking(false);
    expect(auth.state().status).toBe('signed_in');
    expect(told).toBe(2);
    // Off, sign-in is off whatever the hook says.
    auth.checking();
    auth.enable(false);
    expect(auth.state()).toEqual({ status: 'off' });
  });

  test('suspended: the signed-in account carries the mark, keeps its count, and can be restored; nobody signed out is suspended', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.suspend();
    expect(auth.state()).toEqual({ status: 'signed_out' });
    await auth.signIn('github');
    expect(auth.state()).toMatchObject({ status: 'signed_in', suspended: true });
    expect(auth.usage()).not.toBeNull();
    auth.suspend(false);
    expect(auth.state()).not.toHaveProperty('suspended');
  });

  test('neither is stored, and a reset clears both', async () => {
    const storage = memory();
    const auth = createStandInAuth({ storage, wait: 0 });
    auth.enable();
    await auth.signIn('github');
    auth.suspend();
    expect(createStandInAuth({ storage, wait: 0 }).state()).not.toHaveProperty('suspended');
    auth.checking();
    auth.reset();
    expect(auth.state()).toEqual({ status: 'signed_out' });
    await auth.signIn('github');
    expect(auth.state()).not.toHaveProperty('suspended');
  });
});

describe('export and delete, on the stand-in', () => {
  test('there is a file only for someone signed in, and it says it is made up', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    expect(await auth.exportData()).toBeNull();
    await auth.signIn('github');
    const file = await auth.exportData();
    expect(file?.name).toBe('circ-account-stand-in.json');
    expect(JSON.parse(file!.text)).toMatchObject({ note: expect.stringContaining('stand-in') });
  });

  test('deleting signs out and says so once; the next sign-in starts from nothing', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    expect(await auth.deleteAccount()).toBe(false);
    await auth.signIn('github');
    auth.setLeft(3);
    expect(await auth.deleteAccount()).toBe(true);
    expect(auth.state()).toEqual({ status: 'signed_out', deleted: true });
    await auth.signIn('github');
    expect(auth.state()).toMatchObject({ status: 'signed_in' });
    expect(auth.usage()?.today.left).toBe(30);
    auth.signOut();
    expect(auth.state()).toEqual({ status: 'signed_out' });
  });
});

describe('what deleting says it removes and keeps', () => {
  test('the lists are whole sentences, and the hash is kept until a day the page names when it knows it', async () => {
    const { ACCOUNT_TEXT } = await import('../src/scripts/agent/account.ts');
    const text = ACCOUNT_TEXT.data;
    expect(text.removed).toHaveLength(4);
    expect(text.removed.join(' ')).not.toContain('message text');
    expect(text.kept('Jan 1')).toHaveLength(5);
    expect(text.kept('Jan 1')[0]).toContain(' They are kept until Jan 1; ');
    expect(text.kept(null)[0]).toContain(' They are kept until the monthly allowance renews; ');
    // The date is the service's: its month turns on the 13th.
    expect(text.kept('Jan 13')[0]).toContain(' They are kept until Jan 13; ');
    // A suspended account is told that the suspension outlasts it.
    expect(text.kept('Jan 1', true)).toHaveLength(6);
    expect(text.kept('Jan 1', true)[0]).toContain('for 12 months');
    expect(text.kept('Jan 1', true)[0]).toContain('A new account made with the same sign-in or address in that time is suspended too.');
    expect(text.kept('Jan 1', false).join(' ')).not.toContain('suspended');
    for (const line of [...text.removed, ...text.kept('Jan 1'), text.final]) expect(line).toMatch(/^[A-Z].*\.$/);
    // What deletion cannot reach is said, not left out.
    const kept = text.kept(null).join(' ');
    for (const word of ['Backups', 'PostHog', 'this browser']) expect(kept).toContain(word);
    // The number is the service's: its litestream.yml keeps 168 hours.
    expect(kept).toContain('for about 7 days.');
  });
});

describe('what the screens say', () => {
  test('there is a line for every reason a sign-in fails and every change that did not happen', async () => {
    const { ACCOUNT_TEXT } = await import('../src/scripts/agent/account.ts');
    const { SIGN_IN_FAILURES } = await import('../src/scripts/agent/account-protocol.ts');
    expect(Object.keys(ACCOUNT_TEXT.reasons).sort()).toEqual([...SIGN_IN_FAILURES, 'session', 'unreachable'].sort());
    const lines = [...Object.values(ACCOUNT_TEXT.reasons), ...Object.values(ACCOUNT_TEXT.problems)];
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) expect(line).toMatch(/^[A-Z].*\.$/);
    // What analytics hold is said once, for the terms and the account page: no message text, and that it stays.
    expect(ACCOUNT_TEXT.analytics).toContain('Never the text of a message.');
    expect(ACCOUNT_TEXT.analytics).toContain('remain after an account is deleted');
    expect(JSON.stringify(ACCOUNT_TEXT)).not.toMatch(/[Ss]hare my message|sharing/);
  });
});

describe('what the composer says while the reader may not send', () => {
  test('nothing when sign-in is off or done; a reason otherwise', async () => {
    const { describeLock } = await import('../src/scripts/agent/account.ts');
    expect(describeLock({ status: 'off' })).toBeNull();
    expect(describeLock({ status: 'signed_in', user: { name: '', email: '', providers: [], plan: '' } })).toBeNull();
    expect(describeLock({ status: 'signed_out' })).toEqual({ placeholder: 'Sign in to ask…', foot: 'not signed in' });
    expect(describeLock({ status: 'expired' })?.placeholder).toBe('Sign in again to ask…');
    // A suspended account is signed in and cannot ask.
    expect(describeLock({ status: 'signed_in', user: { name: '', email: '', providers: [], plan: '' }, suspended: true })).toEqual({ placeholder: 'This account is suspended.', foot: 'suspended' });
    expect(describeLock({ status: 'consent', user: { name: '', email: '', providers: [], plan: '' } })?.foot).toBe('not started');
    expect(describeLock({ status: 'checking' })).toEqual({ placeholder: 'Checking sign-in…', foot: 'checking sign-in' });
    expect(describeLock({ status: 'signed_out', reason: 'denied' })?.foot).toBe('not signed in');
  });
});

describe('the words for a sign-in that is still being checked', () => {
  test('one line for the panel, and what the composer and the footer say meanwhile', async () => {
    const { ACCOUNT_TEXT } = await import('../src/scripts/agent/account.ts');
    expect(ACCOUNT_TEXT.checking).toEqual({ line: 'Checking whether you are signed in…', placeholder: 'Checking sign-in…', foot: 'checking sign-in' });
  });
});
