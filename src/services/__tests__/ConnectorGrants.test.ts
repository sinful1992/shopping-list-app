/**
 * Task 220: Settings → Connected apps service. Parsing (data written by the connector server, read as untrusted),
 * the grant-scopes call (headers, body, status mapping, one token refresh), Disconnect with its direct-delete
 * fallback, Disconnect all, account-deletion cleanup, the live reads and the per-grant untick queue.
 */
// @env values are inlined by the dotenv babel plugin at transform time, so the defaults below follow the local
// .env; the tests pass explicit values and only check that the defaults are wired to the same builders.
jest.mock('../CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));

let mockTree: Record<string, unknown> = {};
let mockRemoved: string[] = [];
let mockDenied = new Set<string>();
let mockUser: { uid: string } | null = { uid: 'u1' };
const mockListeners: Array<{ path: string; q: unknown[]; cb: (s: unknown) => void; err: (e: Error) => void }> = [];

jest.mock('@react-native-firebase/database', () => ({
  getDatabase: jest.fn(() => ({})),
  ref: jest.fn((_db: unknown, path: string) => ({ path })),
  get: jest.fn((r: { path: string }) => {
    if (mockDenied.has(`get ${r.path}`)) return Promise.reject(new Error('permission_denied'));
    return Promise.resolve({ val: () => mockTree[r.path] ?? null });
  }),
  remove: jest.fn((r: { path: string }) => {
    if (mockDenied.has(r.path)) return Promise.reject(new Error('permission_denied'));
    mockRemoved.push(r.path);
    return Promise.resolve();
  }),
  query: jest.fn((r: { path: string }, ...q: unknown[]) => ({ path: r.path, q })),
  orderByKey: jest.fn(() => 'orderByKey'),
  limitToLast: jest.fn((n: number) => `limitToLast(${n})`),
  onValue: jest.fn((r: { path: string; q?: unknown[] }, cb: (s: unknown) => void, err: (e: Error) => void) => {
    const l = { path: r.path, q: r.q ?? [], cb, err };
    mockListeners.push(l);
    return () => { mockListeners.splice(mockListeners.indexOf(l), 1); };
  }),
  getAuth: jest.fn(() => ({ currentUser: mockUser })),
  getIdToken: jest.fn((_u: unknown, force?: boolean) => Promise.resolve(force ? 'fresh-token' : 'cached-token')),
}));

import {
  AuthDeps, CONNECTOR_SCOPES, GrantScopesError, consentOrigin, createScopeQueue, defaultAuthDeps,
  deleteConnectorData, describeActivity, disconnectAll, disconnectGrant, formatWhen, grantScopesUrl,
  parseActivity, parseGrants, scopesWithout, setGrantScopes, subscribeActivity, subscribeGrants, ActivityEntry, SCOPE_LABELS,
} from '../ConnectorGrants';
import CrashReporting from '../CrashReporting';

const URL = 'https://ref.supabase.co/functions/v1/connector-auth/grant-scopes';

function res(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300, status,
    json: () => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body)),
  } as unknown as Response;
}

function deps(responses: Array<Response | Error>, over: Partial<AuthDeps> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = jest.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('unexpected fetch');
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  });
  const getToken = jest.fn((force: boolean) => Promise.resolve(force ? 'fresh' : 'cached'));
  const d: AuthDeps = {
    fetch: fetchMock as unknown as typeof fetch, getToken, url: URL, origin: 'https://proj.firebaseapp.com',
    timeoutMs: 1000, ...over,
  };
  return { d, calls, fetchMock, getToken };
}

beforeEach(() => {
  mockTree = {};
  mockRemoved = [];
  mockDenied = new Set();
  mockUser = { uid: 'u1' };
  mockListeners.length = 0;
  jest.clearAllMocks();
});

describe('parseGrants', () => {
  it('returns [] for null, arrays and non-objects', () => {
    expect(parseGrants(null)).toEqual([]);
    expect(parseGrants([{ a: 1 }])).toEqual([]);
    expect(parseGrants('x')).toEqual([]);
  });

  it('keeps known scopes in fixed order, ignores offline_access, false values and unknown scopes', () => {
    const [g] = parseGrants({
      g1: {
        client_name: 'Claude', created_at: 10, last_used_at: 20,
        scopes: { 'lists:delete': true, offline_access: true, 'lists:read': true, 'lists:write': 1 as unknown as boolean, admin: true },
      },
    });
    expect(g).toEqual({ gid: 'g1', clientName: 'Claude', scopes: ['lists:read', 'lists:delete'], createdAt: 10, lastUsedAt: 20 });
  });

  it('survives junk records and fields', () => {
    const out = parseGrants({
      bad: 'string', arr: [1], g2: { client_name: 42, scopes: ['lists:read'], created_at: 'yesterday', last_used_at: NaN },
    });
    expect(out).toEqual([{ gid: 'g2', clientName: 'Unknown app', scopes: [], createdAt: null, lastUsedAt: null }]);
  });

  it('truncates long names and strips control characters', () => {
    const [g] = parseGrants({ g: { client_name: `Evil\n\u0000${'x'.repeat(200)}` } });
    expect(g.clientName.length).toBe(60);
    expect([...g.clientName].some(c => c.charCodeAt(0) < 32)).toBe(false);
    expect(g.clientName.startsWith('Evil')).toBe(true);
  });

  it('sorts most recently used first, falling back to created, then gid', () => {
    const out = parseGrants({
      old: { created_at: 1 }, used: { created_at: 2, last_used_at: 50 }, fresh: { created_at: 40 }, b: {}, a: {},
    });
    expect(out.map(g => g.gid)).toEqual(['used', 'fresh', 'old', 'a', 'b']);
  });
});

describe('parseActivity', () => {
  it('returns [] for non-objects', () => {
    expect(parseActivity(undefined)).toEqual([]);
    expect(parseActivity([1])).toEqual([]);
  });

  it('parses entries newest first and breaks ties by push id', () => {
    const out = parseActivity({
      '-A': { at: 5, gid: 'g', client_name: 'Claude', tool: 'add_items', list_name: 'Tesco', count: 3, result: 'ok' },
      '-C': { at: 9, tool: 'connect' },
      '-B': { at: 5, tool: 'get_list' },
      junk: 7,
    });
    expect(out.map(e => e.id)).toEqual(['-C', '-B', '-A']);
    expect(out[2]).toEqual({
      id: '-A', at: 5, gid: 'g', clientName: 'Claude', tool: 'add_items', listName: 'Tesco', count: 3, result: 'ok',
    });
    expect(out[0]).toMatchObject({ clientName: 'Unknown app', listName: '', count: null, result: 'ok' });
  });
});

describe('describeActivity', () => {
  const e = (over: Partial<ActivityEntry>): ActivityEntry => ({
    id: 'x', at: 1, gid: 'g', clientName: 'Claude', tool: '', listName: '', count: null, result: 'ok', ...over,
  });

  it.each([
    ['connect', 'Connected'],
    ['permissions', 'Permissions changed in the app'],
    ['disconnect', 'Disconnected in the app'],
    ['revoke', 'Disconnected from Claude'],
    ['expired', 'Signed out after 30 days without use'],
    ['replaced', 'Removed: too many connections, the oldest one goes'],
    ['code_reuse', 'Blocked: a sign-in code was used twice, connection removed'],
    ['token_reuse', 'Blocked: an old sign-in was reused, connection removed'],
  ])('server event %s', (tool, text) => {
    expect(describeActivity(e({ tool, result: 'revoked' }))).toBe(text);
  });

  it('describes each tool', () => {
    expect(describeActivity(e({ tool: 'list_lists' }))).toBe('Looked at your lists');
    expect(describeActivity(e({ tool: 'get_list', listName: 'Tesco' }))).toBe('Read list "Tesco"');
    expect(describeActivity(e({ tool: 'create_list', listName: 'Party' }))).toBe('Created list "Party"');
    expect(describeActivity(e({ tool: 'add_items', listName: 'Tesco', count: 1 }))).toBe('Added 1 item to "Tesco"');
    expect(describeActivity(e({ tool: 'add_shopping_text', count: 4 }))).toBe('Added 4 items');
    expect(describeActivity(e({ tool: 'add_items' }))).toBe('Added 0 items');
    expect(describeActivity(e({ tool: 'delete_list', listName: 'Old' }))).toBe('Deleted list "Old"');
    expect(describeActivity(e({ tool: 'edit_items', listName: 'Tesco', count: 2 }))).toBe('Edited 2 items in "Tesco"');
    expect(describeActivity(e({ tool: 'edit_items', listName: 'Tesco', count: 1 }))).toBe('Edited 1 item in "Tesco"');
    expect(describeActivity(e({ tool: 'edit_items' }))).toBe('Edited 0 items');
    expect(describeActivity(e({ tool: 'edit_items', listName: 'Tesco', result: 'invalid_input' })))
      .toBe('Edited 0 items in "Tesco" — failed (rejected)');
  });

  it('shows failures with a plain reason, unknown ones raw', () => {
    expect(describeActivity(e({ tool: 'delete_list', result: 'insufficient_scope' })))
      .toBe('Deleted list — failed (not allowed)');
    expect(describeActivity(e({ tool: 'get_list', result: 'weird_code' }))).toBe('Read list — failed (weird_code)');
  });

  it('shows unknown tools as they are', () => {
    expect(describeActivity(e({ tool: 'future_tool' }))).toBe('future_tool');
    expect(describeActivity(e({ tool: '' }))).toBe('Unknown action');
  });
});

describe('formatWhen', () => {
  it('formats local date and time', () => {
    const ts = new Date(2026, 11, 3, 9, 5).getTime();
    expect(formatWhen(ts)).toBe('3 Dec 2026, 09:05');
  });
  it('shows a dash for missing or bad times', () => {
    expect(formatWhen(null)).toBe('—');
    expect(formatWhen(0)).toBe('—');
    expect(formatWhen(-5)).toBe('—');
    expect(formatWhen(Infinity)).toBe('—');
  });
});

describe('scopesWithout', () => {
  it('removes one scope and keeps fixed order', () => {
    expect(scopesWithout(['lists:delete', 'lists:read', 'lists:write'], 'lists:write')).toEqual(['lists:read', 'lists:delete']);
  });
  it('is a no-op for a scope not held, and empty for the last one', () => {
    expect(scopesWithout(['lists:read'], 'lists:delete')).toEqual(['lists:read']);
    expect(scopesWithout(['lists:read'], 'lists:read')).toEqual([]);
  });
});

describe('grantScopesUrl / consentOrigin', () => {
  it('builds the endpoint from SUPABASE_URL, trailing slashes trimmed', () => {
    expect(grantScopesUrl('https://ref.supabase.co')).toBe(URL);
    expect(grantScopesUrl(' https://ref.supabase.co// ')).toBe(URL);
  });
  it('refuses empty, http and pathy base URLs', () => {
    expect(grantScopesUrl('')).toBeNull();
    expect(grantScopesUrl(undefined as unknown as string)).toBeNull();
    expect(grantScopesUrl('http://ref.supabase.co')).toBeNull();
    expect(grantScopesUrl('https://ref.supabase.co/x')).toBeNull();
    expect(grantScopesUrl('https://a b')).toBeNull();
  });
  it('builds the origin from FIREBASE_AUTH_DOMAIN and refuses junk', () => {
    expect(consentOrigin('proj.firebaseapp.com')).toBe('https://proj.firebaseapp.com');
    expect(consentOrigin('proj.web.app')).toBe('https://proj.web.app');
    expect(consentOrigin('')).toBeNull();
    expect(consentOrigin('localhost')).toBeNull();
    expect(consentOrigin('evil.com/path')).toBeNull();
    expect(consentOrigin('https://proj.web.app')).toBeNull();
  });
});

describe('defaultAuthDeps', () => {
  it('uses the build config and the signed-in user token', async () => {
    const d = defaultAuthDeps();
    expect(d.url).toBe(grantScopesUrl());
    expect(d.origin).toBe(consentOrigin());
    expect(d.timeoutMs).toBe(15000);
    await expect(d.getToken(false)).resolves.toBe('cached-token');
    await expect(d.getToken(true)).resolves.toBe('fresh-token');
  });
  it('refuses to get a token when nobody is signed in', async () => {
    mockUser = null;
    await expect(defaultAuthDeps().getToken(false)).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('calls the global fetch', async () => {
    const g = global as unknown as { fetch: unknown };
    const saved = g.fetch;
    g.fetch = jest.fn(() => Promise.resolve(res(200, { scopes: [] })));
    try {
      await defaultAuthDeps().fetch('https://x', {});
      expect(g.fetch).toHaveBeenCalledWith('https://x', {});
    } finally { g.fetch = saved; }
  });
});

describe('setGrantScopes', () => {
  it('posts {gid, scopes} with the ID token and the consent origin', async () => {
    const { d, calls } = deps([res(200, { scopes: ['lists:read'] })]);
    await expect(setGrantScopes('g1', ['lists:read'], d)).resolves.toEqual(['lists:read']);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(URL);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({
      Authorization: 'Bearer cached', 'Content-Type': 'application/json', Origin: 'https://proj.firebaseapp.com',
    });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ gid: 'g1', scopes: ['lists:read'] });
  });

  it('sends scopes in fixed order without duplicates', async () => {
    const { d, calls } = deps([res(200, { scopes: [] })]);
    await setGrantScopes('g1', ['lists:delete', 'lists:read', 'lists:read'], d);
    expect(JSON.parse(calls[0].init.body as string).scopes).toEqual(['lists:read', 'lists:delete']);
  });

  it('retries once with a fresh token on 401', async () => {
    const { d, calls } = deps([res(401), res(200, { scopes: [] })]);
    await expect(setGrantScopes('g1', [], d)).resolves.toEqual([]);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe('Bearer fresh');
  });

  it('gives up after the second 401', async () => {
    const { d, fetchMock } = deps([res(401), res(401)]);
    await expect(setGrantScopes('g1', [], d)).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [404, undefined, 'not_found'],
    [403, { error: 'scope_add_needs_consent' }, 'needs_consent'],
    [403, { error: 'forbidden_origin' }, 'server'],
    [403, undefined, 'server'],
    [429, undefined, 'rate_limited'],
    [500, undefined, 'server'],
    [400, { error: 'invalid_scope' }, 'server'],
  ])('maps status %i to %s', async (status, body, code) => {
    const { d } = deps([res(status, body)]);
    const err = await setGrantScopes('g1', [], d).catch(e => e);
    expect(err).toBeInstanceOf(GrantScopesError);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  });

  it('maps a network failure', async () => {
    const { d } = deps([new TypeError('Network request failed')]);
    await expect(setGrantScopes('g1', [], d)).rejects.toMatchObject({ code: 'network' });
  });

  it('aborts a request that hangs past the timeout', async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = jest.fn((_u: string, init: RequestInit) => new Promise((_r, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      const { d } = deps([], { fetch: fetchMock as unknown as typeof fetch, timeoutMs: 50 });
      const p = setGrantScopes('g1', [], d).catch(e => e);
      await Promise.resolve(); await Promise.resolve();
      jest.advanceTimersByTime(60);
      expect(await p).toMatchObject({ code: 'network' });
    } finally { jest.useRealTimers(); }
  });

  it('refuses without a URL or origin and never calls fetch', async () => {
    for (const over of [{ url: null }, { origin: null }]) {
      const { d, fetchMock } = deps([], over);
      await expect(setGrantScopes('g1', [], d)).rejects.toMatchObject({ code: 'not_configured' });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it('reads only known scopes from an odd success body', async () => {
    const { d } = deps([res(200, { scopes: ['admin', 'lists:write'] })]);
    await expect(setGrantScopes('g1', ['lists:write'], d)).resolves.toEqual(['lists:write']);
    const { d: d2 } = deps([res(200)]);
    await expect(setGrantScopes('g1', ['lists:write'], d2)).resolves.toEqual([]);
  });
});

describe('disconnectGrant', () => {
  it('disconnects through the server (scopes []) and does not delete directly', async () => {
    const { d, calls } = deps([res(200, { scopes: [] })]);
    await expect(disconnectGrant('u1', 'g1', d)).resolves.toBe('server');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ gid: 'g1', scopes: [] });
    expect(mockRemoved).toEqual([]);
  });

  // Staging S2 (3 Dec): the grant came from connector-auth-staging, the app's grant-scopes (production, not yet
  // deployed) answered 404, and Disconnect left the grant in place while Claude kept working. A 404 never proves
  // the grant is gone, so the app deletes it itself.
  it('still deletes the grant directly when the server answers 404', async () => {
    const { d } = deps([res(404)]);
    await expect(disconnectGrant('u1', 'g1', d)).resolves.toBe('direct');
    expect(mockRemoved).toEqual(['/connector/grants/u1/g1']);
  });

  it.each([
    ['network', [new TypeError('offline')]],
    ['server error', [res(503)]],
    ['rate limit', [res(429)]],
    ['auth', [res(401), res(401)]],
  ])('falls back to deleting the grant directly on %s', async (_n, responses) => {
    const { d } = deps(responses as Array<Response | Error>);
    await expect(disconnectGrant('u1', 'g1', d)).resolves.toBe('direct');
    expect(mockRemoved).toEqual(['/connector/grants/u1/g1']);
  });

  it('falls back when the build has no server config', async () => {
    const { d } = deps([], { url: null });
    await expect(disconnectGrant('u1', 'g1', d)).resolves.toBe('direct');
  });

  it('throws when the server and the direct delete both fail', async () => {
    mockDenied.add('/connector/grants/u1/g1');
    const { d } = deps([new TypeError('offline')]);
    await expect(disconnectGrant('u1', 'g1', d)).rejects.toThrow('permission_denied');
  });
});

describe('disconnectAll', () => {
  it('disconnects each grant then sweeps the user grants path', async () => {
    const { d, calls } = deps([res(200, { scopes: [] }), res(200, { scopes: [] })]);
    await disconnectAll('u1', ['g1', 'g2'], d);
    expect(calls.map(c => JSON.parse(c.init.body as string).gid)).toEqual(['g1', 'g2']);
    expect(mockRemoved).toEqual(['/connector/grants/u1']);
  });

  it('keeps going when one grant fails, and the sweep still removes everything', async () => {
    mockDenied.add('/connector/grants/u1/g1');
    const { d } = deps([new TypeError('offline'), res(200, { scopes: [] })]);
    await disconnectAll('u1', ['g1', 'g2'], d);
    expect(CrashReporting.recordError).toHaveBeenCalled();
    expect(mockRemoved).toEqual(['/connector/grants/u1']);
  });

  it('throws when the sweep is refused', async () => {
    mockDenied.add('/connector/grants/u1');
    const { d } = deps([]);
    await expect(disconnectAll('u1', [], d)).rejects.toThrow('permission_denied');
  });
});

describe('deleteConnectorData', () => {
  it('disconnects every grant on the server, then removes grants, made and audit', async () => {
    mockTree['/connector/grants/u1'] = { g1: { scopes: { 'lists:read': true } }, g2: {} };
    const { d, calls } = deps([res(200, { scopes: [] }), res(200, { scopes: [] })]);
    await deleteConnectorData('u1', d);
    expect(calls.map(c => JSON.parse(c.init.body as string))).toEqual(
      expect.arrayContaining([{ gid: 'g1', scopes: [] }, { gid: 'g2', scopes: [] }]));
    expect(mockRemoved).toEqual(['/connector/grants/u1', '/connector/made/u1', '/connector/audit/u1']);
  });

  it('still removes everything when the server is unreachable', async () => {
    mockTree['/connector/grants/u1'] = { g1: {} };
    const { d } = deps([new TypeError('offline')]);
    await deleteConnectorData('u1', d);
    expect(mockRemoved).toEqual(['/connector/grants/u1', '/connector/made/u1', '/connector/audit/u1']);
  });

  it('never throws: a refused read or remove is recorded and the rest still runs', async () => {
    mockDenied = new Set(['get /connector/grants/u1', '/connector/grants/u1', '/connector/made/u1']);
    const { d } = deps([]);
    await expect(deleteConnectorData('u1', d)).resolves.toBeUndefined();
    expect(mockRemoved).toEqual(['/connector/audit/u1']);
    expect(CrashReporting.recordError).toHaveBeenCalledTimes(3);
  });

  it('disconnects grants in parallel, so a hung server costs one timeout, not one per grant (linus #16564 b)', async () => {
    mockTree['/connector/grants/u1'] = { g1: {}, g2: {}, g3: {} };
    let started = 0;
    const releases: Array<() => void> = [];
    const fetchMock = jest.fn(() => { started++; return new Promise<Response>(res2 => releases.push(() => res2(res(200, { scopes: [] })))); });
    const { d } = deps([], { fetch: fetchMock as unknown as typeof fetch });
    const p = deleteConnectorData('u1', d);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(started).toBe(3);
    releases.forEach(r => r());
    await p;
    expect(mockRemoved).toEqual(['/connector/grants/u1', '/connector/made/u1', '/connector/audit/u1']);
  });

  it('makes no server call when there are no grants', async () => {
    const { d, fetchMock } = deps([]);
    await deleteConnectorData('u1', d);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('subscribeGrants / subscribeActivity', () => {
  it('listens on the user grants and parses each snapshot; unsubscribe stops it', () => {
    const onData = jest.fn();
    const off = subscribeGrants('u1', onData, jest.fn());
    expect(mockListeners[0].path).toBe('/connector/grants/u1');
    mockListeners[0].cb({ val: () => ({ g1: { client_name: 'Claude', scopes: { 'lists:read': true } } }) });
    expect(onData).toHaveBeenCalledWith([expect.objectContaining({ gid: 'g1', scopes: ['lists:read'] })]);
    off();
    expect(mockListeners).toHaveLength(0);
  });

  it('passes listener errors through', () => {
    const onError = jest.fn();
    subscribeGrants('u1', jest.fn(), onError);
    mockListeners[0].err(new Error('permission_denied'));
    expect(onError).toHaveBeenCalled();
  });

  it('reads only the newest activity entries by key', () => {
    const onData = jest.fn();
    subscribeActivity('u1', onData, jest.fn(), 7);
    expect(mockListeners[0]).toMatchObject({ path: '/connector/audit/u1', q: ['orderByKey', 'limitToLast(7)'] });
    mockListeners[0].cb({ val: () => ({ '-a': { at: 1, tool: 'connect' } }) });
    expect(onData).toHaveBeenCalledWith([expect.objectContaining({ id: '-a', tool: 'connect' })]);
  });

  it('defaults to 50 activity entries', () => {
    subscribeActivity('u1', jest.fn(), jest.fn());
    expect(mockListeners[0].q).toEqual(['orderByKey', 'limitToLast(50)']);
  });
});

describe('createScopeQueue', () => {
  function deferred() {
    let resolve!: () => void; let reject!: (e: Error) => void;
    const promise = new Promise<void>((res2, rej) => { resolve = res2; reject = rej; });
    return { promise, resolve, reject };
  }

  it('sends one request and goes idle', async () => {
    const send = jest.fn(() => Promise.resolve());
    const q = createScopeQueue(send, jest.fn());
    await q.request('g1', ['lists:read']);
    expect(send).toHaveBeenCalledWith('g1', ['lists:read']);
    expect(q.busy('g1')).toBe(false);
  });

  it('keeps quick unticks: sends the newest wanted set after the one in flight, skipping stale ones', async () => {
    const first = deferred();
    const send = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const q = createScopeQueue(send, jest.fn());
    const run = q.request('g1', ['lists:read', 'lists:write']);
    expect(q.request('g1', ['lists:read'])).toBeUndefined();
    expect(q.request('g1', [])).toBeUndefined();
    expect(q.busy('g1')).toBe(true);
    first.resolve();
    await run;
    expect(send.mock.calls).toEqual([['g1', ['lists:read', 'lists:write']], ['g1', []]]);
    expect(q.busy('g1')).toBe(false);
  });

  it('runs different grants independently', async () => {
    const a = deferred();
    const send = jest.fn((gid: string) => (gid === 'a' ? a.promise : Promise.resolve()));
    const q = createScopeQueue(send, jest.fn());
    const ra = q.request('a', []);
    await q.request('b', []);
    expect(q.busy('a')).toBe(true);
    expect(q.busy('b')).toBe(false);
    a.resolve();
    await ra;
  });

  it('reports an error, drops anything queued behind it, and accepts new requests after', async () => {
    const first = deferred();
    const send = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const onError = jest.fn();
    const q = createScopeQueue(send, onError);
    const run = q.request('g1', ['lists:read']);
    q.request('g1', []);
    first.reject(new Error('boom'));
    await run;
    expect(onError).toHaveBeenCalledWith('g1', expect.any(Error));
    expect(send).toHaveBeenCalledTimes(1);
    await q.request('g1', ['lists:read']);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it('exposes the three user-facing scopes only', () => {
  expect(CONNECTOR_SCOPES).toEqual(['lists:read', 'lists:write', 'lists:delete']);
});

it('task 221: the write label matches the consent page and mentions editing items', () => {
  expect(SCOPE_LABELS['lists:write']).toBe('Create lists, add items and edit items');
});
