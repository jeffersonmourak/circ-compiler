// The account's addresses and the reading of a sign-in's return.
import { describe, expect, test } from 'bun:test';
import { ACCOUNT_PATHS, FREE_DAILY_MESSAGES, POLICY_VERSION, SIGN_IN_FAILURES, readSignInReturn, signInAddress } from '../src/scripts/agent/account-protocol.ts';
import { ACCOUNT_TEXT } from '../src/scripts/agent/account.ts';

describe('the address that starts a sign-in', () => {
  test('it names the provider, the policy the reader agreed to and the page to come back to', () => {
    const address = new URL(signInAddress('https://api.circ-lang.org', 'github', '/playground/?p=half adder#x'));
    expect(address.origin + address.pathname).toBe('https://api.circ-lang.org/auth/github/start');
    expect(Object.fromEntries(address.searchParams)).toEqual({ consent: POLICY_VERSION, return: '/playground/?p=half adder#x' });
    expect(signInAddress('http://localhost:8787', 'google', '/playground/')).toBe(`http://localhost:8787/auth/google/start?consent=${POLICY_VERSION}&return=%2Fplayground%2F`);
    expect(ACCOUNT_PATHS).toMatchObject({ logout: '/auth/logout', me: '/v1/me', export: '/v1/me/export' });
  });
});

describe('what a return address says', () => {
  test('ok, and the address without the service’s words', () => {
    expect(readSignInReturn('?signin=ok')).toEqual({ outcome: 'ok', reason: null, rest: '' });
    expect(readSignInReturn('?p=adder&signin=ok&view=live')).toEqual({ outcome: 'ok', reason: null, rest: '?p=adder&view=live' });
  });

  test('failed, with each reason the service gives', () => {
    for (const reason of SIGN_IN_FAILURES) expect(readSignInReturn(`?signin=failed&reason=${reason}`)).toEqual({ outcome: 'failed', reason, rest: '' });
  });

  test('a reason this page does not know, or none, is the provider’s failure; a reason beside ok is dropped', () => {
    expect(readSignInReturn('?signin=failed&reason=something_new')!.reason).toBe('provider');
    expect(readSignInReturn('?signin=failed')!.reason).toBe('provider');
    expect(readSignInReturn('?signin=ok&reason=denied')).toEqual({ outcome: 'ok', reason: null, rest: '' });
  });

  test('an address that says nothing about a sign-in gives null', () => {
    for (const search of ['', '?', '?p=adder', '?signin=', '?signin=maybe', '?reason=denied']) expect(readSignInReturn(search)).toBeNull();
  });
});

describe('the free daily total', () => {
  test('the sign-in card says the number the service starts from, and it is written once', () => {
    expect(FREE_DAILY_MESSAGES).toBe(30);
    expect(ACCOUNT_TEXT.signIn.body).toBe(`Free, ${FREE_DAILY_MESSAGES} messages a day.`);
    expect(ACCOUNT_TEXT.signIn.body).toBe('Free, 30 messages a day.');
  });
});
