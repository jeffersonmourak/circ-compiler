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

  test('a first sign-in is made with the terms already agreed to, and carries the choice about message text', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    let told = 0;
    auth.onChange(() => { told += 1; });
    await auth.signIn('github', { shareText: true });
    expect(auth.state()).toMatchObject({ status: 'signed_in', user: { email: 'ada@example.org', providers: ['github'] }, shareText: true });
    expect(told).toBe(1);
    expect(auth.standIn).toBe('This is a stand-in. No account exists and nothing here is sent anywhere.');
  });

  test('signing out and in again takes the choice made at the new sign-in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    await auth.signIn('google', { shareText: true });
    auth.signOut();
    expect(auth.state()).toEqual({ status: 'signed_out' });
    await auth.signIn('google', { shareText: false });
    expect(auth.state()).toMatchObject({ status: 'signed_in', shareText: false });
  });

  test('a policy that changed asks for the agreement again, keeps the choice about message text, and only of someone signed in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.needConsent();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github', { shareText: true });
    auth.needConsent();
    expect(auth.state().status).toBe('consent');
    auth.accept();
    expect(auth.state()).toMatchObject({ status: 'signed_in', shareText: true });
  });

  test('agreeing does nothing unless the terms are being asked', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.accept();
    expect(auth.state()).toEqual({ status: 'signed_out' });
  });

  test('a session that ends keeps the agreement and the choice: signing in again goes straight back', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.expire();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github', { shareText: true });
    auth.expire();
    expect(auth.state()).toEqual({ status: 'expired' });
    // No terms this time, so no choices are passed.
    await auth.signIn('google');
    expect(auth.state()).toMatchObject({ status: 'signed_in', user: { providers: ['google'] }, shareText: true });
  });

  test('the sharing choice changes only while signed in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.setShareText(true);
    await auth.signIn('github', { shareText: false });
    auth.setShareText(true);
    expect(auth.state()).toMatchObject({ shareText: true });
  });

  test('a provider that turns the reader away leaves them signed out with the reason, once', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.failNext();
    await auth.signIn('github', { shareText: false });
    expect(auth.state()).toEqual({ status: 'signed_out', reason: 'provider' });
    // The reason is not stored: another visit starts clean.
    await auth.signIn('github', { shareText: false });
    expect(auth.state().status).toBe('signed_in');
    auth.signOut();
    expect(auth.state()).toEqual({ status: 'signed_out' });
  });

  test('where the reader had got to survives a reload, and reset forgets it', async () => {
    const storage = memory();
    const first = createStandInAuth({ storage, wait: 0 });
    first.enable();
    await first.signIn('github', { shareText: true });
    const second = createStandInAuth({ storage, wait: 0 });
    expect(second.state()).toMatchObject({ status: 'signed_in', shareText: true });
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

describe('what the screens say', () => {
  test('there is a line for every reason a sign-in fails and every change that did not happen', async () => {
    const { ACCOUNT_TEXT } = await import('../src/scripts/agent/account.ts');
    const { SIGN_IN_FAILURES } = await import('../src/scripts/agent/account-protocol.ts');
    expect(Object.keys(ACCOUNT_TEXT.reasons).sort()).toEqual([...SIGN_IN_FAILURES, 'session', 'unreachable'].sort());
    const lines = [...Object.values(ACCOUNT_TEXT.reasons), ...Object.values(ACCOUNT_TEXT.problems)];
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) expect(line).toMatch(/^[A-Z].*\.$/);
    // With the choice on, the account page says where the text goes.
    expect(ACCOUNT_TEXT.account.shareOn).toContain('PostHog');
  });
});

describe('what the composer says while the reader may not send', () => {
  test('nothing when sign-in is off or done; a reason otherwise', async () => {
    const { describeLock } = await import('../src/scripts/agent/account.ts');
    expect(describeLock({ status: 'off' })).toBeNull();
    expect(describeLock({ status: 'signed_in', user: { name: '', email: '', providers: [], plan: '' }, shareText: false })).toBeNull();
    expect(describeLock({ status: 'signed_out' })).toEqual({ placeholder: 'Sign in to ask…', foot: 'not signed in' });
    expect(describeLock({ status: 'expired' })?.placeholder).toBe('Sign in again to ask…');
    expect(describeLock({ status: 'consent', user: { name: '', email: '', providers: [], plan: '' } })?.foot).toBe('not started');
    expect(describeLock({ status: 'checking' })).toEqual({ placeholder: 'Checking your sign-in…', foot: 'checking' });
    expect(describeLock({ status: 'signed_out', reason: 'denied' })?.foot).toBe('not signed in');
  });
});
