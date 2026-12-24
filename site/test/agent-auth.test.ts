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

  test('a first sign-in stops at the terms; agreeing starts the session', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    let told = 0;
    auth.onChange(() => { told += 1; });
    await auth.signIn('github');
    expect(auth.state()).toMatchObject({ status: 'consent', user: { email: 'ada@example.org', providers: ['github'] } });
    auth.accept({ shareText: true });
    expect(auth.state()).toMatchObject({ status: 'signed_in', shareText: true });
    expect(told).toBe(2);
  });

  test('cancelling at the terms signs out, and the next sign-in asks again', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    await auth.signIn('google');
    auth.signOut();
    expect(auth.state()).toEqual({ status: 'signed_out' });
    await auth.signIn('google');
    expect(auth.state().status).toBe('consent');
  });

  test('a policy that changed asks for the agreement again, keeps the choice about message text, and only of someone signed in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.needConsent();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github');
    auth.accept({ shareText: true });
    auth.needConsent();
    expect(auth.state().status).toBe('consent');
    auth.accept({ shareText: true });
    expect(auth.state()).toMatchObject({ status: 'signed_in', shareText: true });
  });

  test('a session that ends keeps the agreement: signing in again goes straight back', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.expire();
    expect(auth.state().status).toBe('signed_out');
    await auth.signIn('github');
    auth.accept({ shareText: false });
    auth.expire();
    expect(auth.state()).toEqual({ status: 'expired' });
    await auth.signIn('google');
    expect(auth.state()).toMatchObject({ status: 'signed_in', user: { providers: ['google'] }, shareText: false });
  });

  test('the sharing choice changes only while signed in', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.setShareText(true);
    await auth.signIn('github');
    auth.accept({ shareText: false });
    auth.setShareText(true);
    expect(auth.state()).toMatchObject({ shareText: true });
  });

  test('a provider that turns the reader away rejects once and changes nothing', async () => {
    const auth = createStandInAuth({ storage: memory(), wait: 0 });
    auth.enable();
    auth.failNext();
    await expect(auth.signIn('github')).rejects.toThrow('GitHub did not finish the sign-in.');
    expect(auth.state()).toEqual({ status: 'signed_out' });
    await auth.signIn('github');
    expect(auth.state().status).toBe('consent');
  });

  test('where the reader had got to survives a reload, and reset forgets it', async () => {
    const storage = memory();
    const first = createStandInAuth({ storage, wait: 0 });
    first.enable();
    await first.signIn('github');
    first.accept({ shareText: true });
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

describe('what the composer says while the reader may not send', () => {
  test('nothing when sign-in is off or done; a reason otherwise', async () => {
    const { describeLock } = await import('../src/scripts/agent/account.ts');
    expect(describeLock({ status: 'off' })).toBeNull();
    expect(describeLock({ status: 'signed_in', user: { name: '', email: '', providers: [], plan: '' }, shareText: false })).toBeNull();
    expect(describeLock({ status: 'signed_out' })).toEqual({ placeholder: 'Sign in to ask…', foot: 'not signed in' });
    expect(describeLock({ status: 'expired' })?.placeholder).toBe('Sign in again to ask…');
    expect(describeLock({ status: 'consent', user: { name: '', email: '', providers: [], plan: '' } })?.foot).toBe('not started');
  });
});
