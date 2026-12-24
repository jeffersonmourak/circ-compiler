// The real sign-in, against a service made up here. circ-services runs the
// same module against its own backend and a fake provider.
import { describe, expect, test } from 'bun:test';
import { POLICY_VERSION, type Me } from '../src/scripts/agent/account-protocol.ts';
import { SIGN_IN_CARRY_KEY, createHostedAuth, type AuthPage } from '../src/scripts/agent/hosted-auth.ts';
import { DRAFT_KEY, readDraft } from '../src/scripts/agent/panel.ts';

const API = 'https://api.circ-lang.org';
const account = (over: Partial<Me> = {}): Me => ({
  user: { id: 'u1', email: 'ada@example.org', displayName: 'Ada L.', createdAt: '2026-12-01T00:00:00.000Z', providers: ['github'] },
  today: { limit: 30, used: 3, left: 27, resetsAt: '2026-12-24T00:00:00.000Z' },
  month: { limitMicros: 2_000_000, usedMicros: 10_000, leftMicros: 1_990_000, resetsAt: '2027-01-01T00:00:00.000Z' },
  traceText: false, consent: { version: POLICY_VERSION, at: '2026-12-01T00:00:00.000Z', current: true }, agentOn: true, ...over,
});

/** A page, a tab's storage and a service, as the Auth sees them. */
function world(options: { search?: string; me?: Me | null; carried?: unknown; down?: boolean; refuse?: string[] } = {}) {
  const held = new Map<string, string>();
  if (options.carried !== undefined) held.set(SIGN_IN_CARRY_KEY, JSON.stringify(options.carried));
  const storage = { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => { held.set(key, value); }, removeItem: (key: string) => { held.delete(key); } };
  const service = { me: options.me === undefined ? null : options.me, down: options.down === true, refuse: new Set<string>(options.refuse ?? []), calls: [] as { method: string; path: string; body: unknown; credentials: unknown }[] };
  const fetcher = async (address: string, init: RequestInit = {}): Promise<Response> => {
    const path = address.slice(API.length);
    const method = init.method ?? 'GET';
    service.calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null, credentials: init.credentials });
    if (service.down) throw new TypeError('fetch failed');
    if (service.refuse.has(`${method} ${path}`)) return new Response('{}', { status: 500 });
    if (path === '/auth/logout') { service.me = null; return new Response(null, { status: 204 }); }
    if (path === '/v1/me/export') return service.me ? new Response('{"user":{"email":"ada@example.org"}}', { status: 200, headers: { 'content-disposition': 'attachment; filename="from-the-service.json"' } }) : new Response('{}', { status: 401 });
    if (path === '/v1/me' && method === 'DELETE') { if (!service.me) return new Response('{}', { status: 401 }); service.me = null; return new Response(null, { status: 204 }); }
    if (!service.me) return new Response('{"error":{"code":"UNAUTHENTICATED"}}', { status: 401 });
    if (method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { traceText?: boolean; consent?: string };
      if (typeof body.traceText === 'boolean') service.me = { ...service.me, traceText: body.traceText };
      if (body.consent === POLICY_VERSION) service.me = { ...service.me, consent: { version: POLICY_VERSION, at: 'now', current: true } };
    }
    return new Response(JSON.stringify(service.me), { status: 200 });
  };
  const address = { search: options.search ?? '', went: [] as string[] };
  const page: AuthPage = { search: () => address.search, here: () => `/playground/${address.search}#x`, setSearch: (search) => { address.search = search; }, go: (to) => { address.went.push(to); } };
  const auth = createHostedAuth({ api: `${API}/`, fetch: fetcher, page, storage });
  const states: string[] = [];
  auth.onChange(() => states.push(auth.state().status));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { auth, service, address, held, states, settle };
}

describe('a page load finds out who it is', () => {
  test('it is checking until the service answers, and asks with the cookie', async () => {
    const w = world({ me: account() });
    expect(w.auth.state()).toEqual({ status: 'checking' });
    await w.auth.ready;
    expect(w.auth.state()).toEqual({ status: 'signed_in', user: { name: 'Ada L.', email: 'ada@example.org', providers: ['github'], plan: 'Free' }, shareText: false });
    expect(w.service.calls).toEqual([{ method: 'GET', path: '/v1/me', body: null, credentials: 'include' }]);
    expect(w.auth.me()?.today.left).toBe(27);
  });

  test('nobody signed in is signed out, with no reason', async () => {
    const w = world();
    await w.auth.ready;
    expect(w.auth.state()).toEqual({ status: 'signed_out' });
    expect(w.auth.me()).toBeNull();
    expect(w.auth.usage()).toBeNull();
  });

  test('a service that does not answer, or answers an error, is signed out and says it could not be reached', async () => {
    const down = world({ me: account(), down: true });
    await down.auth.ready;
    expect(down.auth.state()).toEqual({ status: 'signed_out', reason: 'unreachable' });
    const broken = world({ me: account(), refuse: ['GET /v1/me'] });
    await broken.auth.ready;
    expect(broken.auth.state()).toEqual({ status: 'signed_out', reason: 'unreachable' });
  });

  test('an account on an earlier policy is asked for the terms again', async () => {
    const w = world({ me: account({ consent: { version: '2026-06', at: 'then', current: false } }) });
    await w.auth.ready;
    expect(w.auth.state().status).toBe('consent');
  });
});

describe('leaving for the provider', () => {
  test('with the terms agreed: the choice is kept in the tab, and the address names the policy and the page to return to', async () => {
    const w = world();
    await w.auth.ready;
    void w.auth.signIn('github', { shareText: true });
    expect(w.address.went).toEqual([`${API}/auth/github/start?consent=${POLICY_VERSION}&return=${encodeURIComponent('/playground/#x')}`]);
    expect(JSON.parse(w.held.get(SIGN_IN_CARRY_KEY)!)).toEqual({ shareText: true });
    // Nothing is decided here: the page is leaving.
    expect(w.auth.state()).toEqual({ status: 'signed_out' });
  });

  test('after a session ended: no choice is carried, and one left from an earlier try is dropped', async () => {
    const w = world({ me: account(), carried: { shareText: true } });
    await w.auth.ready;
    w.held.set(SIGN_IN_CARRY_KEY, JSON.stringify({ shareText: true }));
    w.auth.expire();
    void w.auth.signIn('google');
    expect(w.address.went[0]).toStartWith(`${API}/auth/google/start?`);
    expect(w.held.has(SIGN_IN_CARRY_KEY)).toBe(false);
  });
});

describe('coming back', () => {
  test('ok: the service’s words leave the address, and the reader is signed in', async () => {
    const w = world({ search: '?p=adder&signin=ok', me: account() });
    await w.auth.ready;
    expect(w.address.search).toBe('?p=adder');
    expect(w.auth.state().status).toBe('signed_in');
  });

  test('ok, with the choice to share made on the terms: it is set on the account once, and taken out of the tab', async () => {
    const w = world({ search: '?signin=ok', me: account(), carried: { shareText: true } });
    await w.auth.ready;
    expect(w.auth.state()).toMatchObject({ status: 'signed_in', shareText: true });
    expect(w.service.calls.filter((call) => call.method === 'PATCH')).toEqual([{ method: 'PATCH', path: '/v1/me', body: { traceText: true }, credentials: 'include' }]);
    expect(w.held.has(SIGN_IN_CARRY_KEY)).toBe(false);
  });

  test('ok, with the box left unticked on the terms, turns off sharing that an earlier sign-in had turned on', async () => {
    const w = world({ search: '?signin=ok', me: account({ traceText: true }), carried: { shareText: false } });
    await w.auth.ready;
    expect(w.auth.state()).toMatchObject({ status: 'signed_in', shareText: false });
  });

  test('a choice is used only on a return that says ok: a plain load leaves the account as it is and drops it', async () => {
    const w = world({ me: account(), carried: { shareText: true } });
    await w.auth.ready;
    expect(w.auth.state()).toMatchObject({ shareText: false });
    expect(w.service.calls.map((call) => call.method)).toEqual(['GET']);
    expect(w.held.has(SIGN_IN_CARRY_KEY)).toBe(false);
  });

  test('failed, for each reason: signed out with that reason, the address clean, and the service not asked', async () => {
    for (const reason of ['consent', 'rate_limited', 'state', 'denied', 'provider', 'email_unverified'] as const) {
      const w = world({ search: `?signin=failed&reason=${reason}&p=adder`, carried: { shareText: true } });
      await w.auth.ready;
      expect(w.auth.state()).toEqual({ status: 'signed_out', reason });
      expect(w.address.search).toBe('?p=adder');
      expect(w.service.calls).toEqual([]);
      expect(w.held.has(SIGN_IN_CARRY_KEY)).toBe(false);
    }
  });

  test('ok, and a service that then knows nobody: the browser did not keep the session', async () => {
    const w = world({ search: '?signin=ok' });
    await w.auth.ready;
    expect(w.auth.state()).toEqual({ status: 'signed_out', reason: 'session' });
  });
});

describe('while signed in', () => {
  test('sharing is shown at once and kept; if the service does not take it, it goes back and says so', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.auth.setShareText(true);
    expect(w.auth.state()).toMatchObject({ shareText: true });
    await w.settle();
    expect(w.auth.state()).toEqual(expect.objectContaining({ status: 'signed_in', shareText: true }));
    expect(w.auth.state()).not.toHaveProperty('problem');
    w.service.refuse.add('PATCH /v1/me');
    w.auth.setShareText(false);
    expect(w.auth.state()).toMatchObject({ shareText: false });
    await w.settle();
    expect(w.auth.state()).toMatchObject({ status: 'signed_in', shareText: true, problem: 'share' });
  });

  test('signing out is shown at once and ends the session at the service', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.auth.signOut();
    expect(w.auth.state()).toEqual({ status: 'signed_out' });
    await w.settle();
    expect(w.service.calls.at(-1)).toEqual({ method: 'POST', path: '/auth/logout', body: null, credentials: 'include' });
    expect(w.service.me).toBeNull();
    expect(w.auth.me()).toBeNull();
  });

  test('a sign-out the service did not take leaves the reader signed in, and says so', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.service.down = true;
    w.auth.signOut();
    await w.settle();
    expect(w.auth.state()).toMatchObject({ status: 'signed_in', problem: 'sign_out' });
  });

  test('a session the service says is over: expired, and a sign-in again goes straight to the provider', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.auth.expire();
    expect(w.auth.state()).toEqual({ status: 'expired' });
    expect(w.auth.me()).toBeNull();
    // Nothing to end at the service: cancelling from there asks it nothing.
    const calls = w.service.calls.length;
    w.auth.signOut();
    await w.settle();
    expect(w.auth.state()).toEqual({ status: 'signed_out' });
    expect(w.service.calls.length).toBe(calls);
  });

  test('expire and needConsent do nothing to someone not signed in', async () => {
    const w = world();
    await w.auth.ready;
    w.auth.expire();
    w.auth.needConsent();
    expect(w.auth.state()).toEqual({ status: 'signed_out' });
  });

  test('a policy that changed: agreeing names the policy in force, and a failure to save it says so', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.service.me = account({ consent: { version: '2026-06', at: 'then', current: false } });
    w.auth.needConsent();
    expect(w.auth.state().status).toBe('consent');
    w.service.refuse.add('PATCH /v1/me');
    w.auth.accept();
    await w.settle();
    expect(w.auth.state()).toMatchObject({ status: 'consent', problem: 'consent' });
    w.service.refuse.clear();
    w.auth.accept();
    await w.settle();
    expect(w.service.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { consent: POLICY_VERSION } });
    expect(w.auth.state().status).toBe('signed_in');
  });

  test('asking again brings the day’s count up to date, and finds a session that ended', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.service.me = account({ today: { limit: 30, used: 4, left: 26, resetsAt: '2026-12-24T00:00:00.000Z' } });
    await w.auth.refresh();
    expect(w.auth.me()?.today.left).toBe(26);
    expect(w.auth.usage()).toEqual({ today: { left: 26, limit: 30, resetsAt: '2026-12-24T00:00:00.000Z' }, month: { used: 0.005, resetsAt: '2027-01-01T00:00:00.000Z' } });
    w.service.me = null;
    await w.auth.refresh();
    expect(w.auth.state()).toEqual({ status: 'expired' });
  });
});

describe('export and delete', () => {
  test('the export is the service’s text under a name the page makes', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    const file = await w.auth.exportData();
    expect(file?.text).toBe('{"user":{"email":"ada@example.org"}}');
    expect(file?.name).toMatch(/^circ-account-\d{4}-\d{2}-\d{2}\.json$/);
    expect(w.service.calls.at(-1)).toEqual({ method: 'GET', path: '/v1/me/export', body: null, credentials: 'include' });
  });

  test('an export that fails says so and changes nothing; the next one that works clears it', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.service.refuse.add('GET /v1/me/export');
    expect(await w.auth.exportData()).toBeNull();
    expect(w.auth.state()).toMatchObject({ status: 'signed_in', problem: 'export' });
    w.service.refuse.clear();
    expect(await w.auth.exportData()).not.toBeNull();
    expect(w.auth.state()).not.toHaveProperty('problem');
  });

  test('deleting leaves the reader signed out, told that it happened, with nothing carried', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    expect(await w.auth.deleteAccount()).toBe(true);
    expect(w.service.calls.at(-1)).toEqual({ method: 'DELETE', path: '/v1/me', body: null, credentials: 'include' });
    expect(w.auth.state()).toEqual({ status: 'signed_out', deleted: true });
    expect(w.auth.me()).toBeNull();
    expect(w.auth.usage()).toBeNull();
  });

  test('a delete the service did not make leaves the account as it was, and says so', async () => {
    const refused = world({ me: account() });
    await refused.auth.ready;
    refused.service.refuse.add('DELETE /v1/me');
    expect(await refused.auth.deleteAccount()).toBe(false);
    expect(refused.auth.state()).toMatchObject({ status: 'signed_in', problem: 'delete' });
    expect(refused.service.me).not.toBeNull();
    const down = world({ me: account() });
    await down.auth.ready;
    down.service.down = true;
    expect(await down.auth.deleteAccount()).toBe(false);
    expect(down.auth.state()).toMatchObject({ status: 'signed_in', problem: 'delete' });
  });

  test('neither is done for someone whose session ended: they are asked to sign in again', async () => {
    const w = world({ me: account() });
    await w.auth.ready;
    w.service.me = null;
    expect(await w.auth.deleteAccount()).toBe(false);
    expect(w.auth.state()).toEqual({ status: 'expired' });
    expect(await w.auth.exportData()).toBeNull();
    const out = world();
    await out.auth.ready;
    expect(await out.auth.deleteAccount()).toBe(false);
    expect(out.service.calls.map((call) => call.method)).toEqual(['GET']);
  });
});

describe('a message being written when the reader leaves to sign in', () => {
  test('is read back for the project it was written in, and for no other', () => {
    const stored = JSON.stringify({ project: 'scratch:abc', text: 'Build me an adder.' });
    expect(readDraft(stored, 'scratch:abc')).toBe('Build me an adder.');
    expect(readDraft(stored, 'scratch:other')).toBeNull();
    for (const odd of [null, '', 'not json', 'null', '{}', JSON.stringify({ project: 'scratch:abc', text: '' }), JSON.stringify({ project: 'scratch:abc', text: 3 })]) expect(readDraft(odd, 'scratch:abc')).toBeNull();
    expect(DRAFT_KEY).toBe('circ.agent.draft');
  });
});
