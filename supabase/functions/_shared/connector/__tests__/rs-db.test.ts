/**
 * Task 220, resource server: the connector's database client (db.ts).
 * IDs refer to docs/connector/THREAT-MODEL.md.
 *
 * Unit tests run everywhere with a fake fetch. The "emulator" suite runs against a real RTDB emulator when
 * CONNECTOR_EMULATOR_URL is set (e.g. http://127.0.0.1:9000), with the app's real rules plus the connector
 * block from DESIGN §9 (replaced by ada's rules once they land); it is skipped, loudly, otherwise.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { generateKeyPairSync, webcrypto } from 'crypto';
import {
  asUser, asSvc, rateLimit, clientIp, conditionalUpdate, isSafeUid, DbError, SVC_UID, limitAnon, ANON_MAX_KEYS, __resetAnonForTests,
  __configureForTests, __serviceTokenForTests,
} from '../db.ts';

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

type Call = { url: string; init: RequestInit };
function fakeFetch(reply: (c: Call) => { status?: number; body?: unknown; etag?: string } = () => ({ body: null })) {
  const calls: Call[] = [];
  const fn = async (url: string, init: RequestInit = {}) => {
    const c = { url, init };
    calls.push(c);
    const r = reply(c);
    const headers = new Headers();
    if (r.etag) headers.set('ETag', r.etag);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200, headers });
  };
  return { fn, calls };
}
const params = (url: string) => new URL(url).searchParams;

afterEach(() => __configureForTests(null));

describe('acting as the user (DESIGN §3)', () => {
  it('RS-T2a: the override is exactly {"uid":"<sub>"} and nothing else, on every method', async () => {
    const f = fakeFetch(c => (c.init.method === 'POST' ? { body: { name: '-Nabc' } } : { body: null, etag: 'e1' }));
    __configureForTests({ dbUrl: 'https://x.firebaseio.com', fetch: f.fn as any, token: async () => 'TOK' });
    const db = asUser('uA');
    await db.get('users/uA/familyGroupId');
    await db.getWithEtag('familyGroups/gA/lists');
    await db.put('familyGroups/gA/lists/l1', { a: 1 });
    await db.patch('familyGroups/gA', { 'items/i1': { n: 1 } });
    await db.remove('familyGroups/gA/items/i1');
    await db.push('familyGroups/gA/items', { n: 1 });
    expect(f.calls).toHaveLength(6);
    for (const c of f.calls) {
      expect(params(c.url).get('auth_variable_override')).toBe('{"uid":"uA"}');
      expect(params(c.url).get('access_token')).toBe('TOK');
    }
  });

  it('svc override is exactly {"uid":"svc:connector"}', async () => {
    const f = fakeFetch();
    __configureForTests({ dbUrl: 'https://x.firebaseio.com', fetch: f.fn as any });
    await asSvc().get('connector/grants/uA/g1');
    expect(params(f.calls[0].url).get('auth_variable_override')).toBe(JSON.stringify({ uid: SVC_UID }));
  });

  it.each([
    ['slash', 'a/b'], ['dot', 'a.b'], ['quote', 'a"b'], ['hash', 'a#b'], ['dollar', 'a$b'], ['bracket', 'a[b'],
    ['control char', 'a\u0001b'], ['129 chars', 'x'.repeat(129)], ['800 chars', 'x'.repeat(800)], ['empty', ''],
    ['svc impersonation', 'svc:connector'], ['svc prefix', 'svc:other'], ['leading space', ' uA'],
    ['not a string', 42 as any], ['null', null as any], ['backslash', 'a\\b'], ['inner space', 'a b'], ['percent', 'a%2Fb'], ['unicode', 'ü'], ['newline', 'a\n'],
  ])('RS-T2c: sub with %s is refused before any request', (_n, uid) => {
    const f = fakeFetch();
    __configureForTests({ fetch: f.fn as any });
    expect(() => asUser(uid)).toThrow(DbError);
    expect(f.calls).toHaveLength(0);
  });

  it('accepts a real-looking Firebase uid of 28 and 128 chars', () => {
    expect(isSafeUid('Xy3kP9qL2mN8vB4cR7tW1zA5sD6f')).toBe(true);
    expect(isSafeUid('a'.repeat(128))).toBe(true);
  });

  it.each(['', 'a//b', '/a', 'a/', 'a/../b', 'a/b.c', 'a/$x', 'a/[0]'])('path %j is refused before any request', async p => {
    const f = fakeFetch();
    __configureForTests({ fetch: f.fn as any });
    await expect(asUser('uA').get(p)).rejects.toThrow(DbError);
    expect(f.calls).toHaveLength(0);
  });

  it('patch keys are checked like paths', async () => {
    const f = fakeFetch();
    __configureForTests({ fetch: f.fn as any });
    await expect(asUser('uA').patch('familyGroups/gA', { 'items/a.b': 1 })).rejects.toThrow(DbError);
    await expect(asUser('uA').patch('familyGroups/gA', [] as any)).rejects.toThrow(DbError);
    expect(f.calls).toHaveLength(0);
  });

  it('ids are URL-encoded (a uid with : and @ survives)', async () => {
    const f = fakeFetch();
    __configureForTests({ dbUrl: 'https://x.firebaseio.com', fetch: f.fn as any });
    await asUser('a:b@c').get('users/a:b@c');
    expect(f.calls[0].url.startsWith('https://x.firebaseio.com/users/a%3Ab%40c.json?')).toBe(true);
  });
});

describe('svc reaches only connector/ (RS-T11e)', () => {
  it.each(['familyGroups/gA', 'users/svc:connector', 'connector', 'connectorx/a', 'x/connector/a'])(
    'svc on %j throws before any request', async p => {
      const f = fakeFetch();
      __configureForTests({ fetch: f.fn as any });
      const db = asSvc();
      await expect(db.get(p)).rejects.toThrow(/connector\//);
      await expect(db.put(p, 1)).rejects.toThrow(DbError);
      await expect(db.remove(p)).rejects.toThrow(DbError);
      await expect(db.push(p, 1)).rejects.toThrow(DbError);
      expect(f.calls).toHaveLength(0);
    });

  it('svc patch at connector/ with a key escaping is impossible (keys cannot contain ..), and a root patch is refused', async () => {
    const f = fakeFetch();
    __configureForTests({ fetch: f.fn as any });
    await expect(asSvc().patch('connector', { 'grants/u/g': 1 })).rejects.toThrow(DbError);
    expect(f.calls).toHaveLength(0);
  });
});

describe('errors never leak the token or URL (RS-T13a)', () => {
  it('a network error says only "network error"', async () => {
    __configureForTests({
      dbUrl: 'https://x.firebaseio.com', token: async () => 'eyJsecret.token.value',
      fetch: (async (url: string) => { throw new Error(`connect ECONNREFUSED ${url}`); }) as any,
    });
    const e = await asUser('uA').get('users/uA').catch(x => x);
    expect(e).toBeInstanceOf(DbError);
    expect(e.code).toBe('unavailable');
    expect(e.message).not.toMatch(/eyJ|access_token|firebaseio/);
  });

  it.each([401, 403])('%i from the database → DbError("denied") with no body echoed', async status => {
    const f = fakeFetch(() => ({ status, body: { error: 'Permission denied access_token=SECRET' } }));
    __configureForTests({ fetch: f.fn as any });
    const e = await asUser('uA').get('users/uA').catch(x => x);
    expect(e.code).toBe('denied');
    expect(e.message).not.toMatch(/SECRET/);
  });

  it('500 → unavailable, body not echoed', async () => {
    const f = fakeFetch(() => ({ status: 500, body: { error: 'boom access_token=SECRET' } }));
    __configureForTests({ fetch: f.fn as any });
    const e = await asUser('uA').get('users/uA').catch(x => x);
    expect(e.code).toBe('unavailable');
    expect(e.message).not.toMatch(/SECRET/);
  });

  it('412 → conflict on put and remove; missing ETag → unavailable', async () => {
    const f = fakeFetch(() => ({ status: 412, body: null }));
    __configureForTests({ fetch: f.fn as any });
    await expect(asSvc().put('connector/codes/h', 1, 'e0')).resolves.toBe('conflict');
    await expect(asSvc().remove('connector/codes/h', 'e0')).resolves.toBe('conflict');
    expect((f.calls[0].init.headers as any)['if-match']).toBe('e0');
    __configureForTests({ fetch: fakeFetch(() => ({ body: 1 })).fn as any });
    await expect(asSvc().getWithEtag('connector/codes/h')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('push with no key in the reply → unavailable', async () => {
    __configureForTests({ fetch: fakeFetch(() => ({ body: { name: 'a/b' } })).fn as any });
    await expect(asSvc().push('connector/audit/uA', {})).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('conditionalUpdate', () => {
  it('fails closed (busy) after CONDITIONAL_TRIES conflicts, writes nothing extra', async () => {
    const f = fakeFetch(c => (c.init.method === 'GET' ? { body: { n: 1 }, etag: 'e' } : { status: 412 }));
    __configureForTests({ fetch: f.fn as any });
    await expect(conditionalUpdate(asSvc(), 'connector/codes/h', () => ({ write: null, result: 1 })))
      .rejects.toMatchObject({ code: 'busy' });
    expect(f.calls.filter(c => c.init.method === 'DELETE')).toHaveLength(3);
  });

  it('decide returning no write → no write request', async () => {
    const f = fakeFetch(() => ({ body: null, etag: 'e' }));
    __configureForTests({ fetch: f.fn as any });
    await expect(conditionalUpdate(asSvc(), 'connector/codes/h', () => ({ result: 'gone' }))).resolves.toBe('gone');
    expect(f.calls).toHaveLength(1);
  });
});

describe('clientIp (task 222: cf-connecting-ip only)', () => {
  const req = (h: Record<string, string>) => new Request('https://x/', { headers: h });
  it.each([
    // what Supabase delivered on staging: caller twice, then a rotating AWS balancer
    [{ 'cf-connecting-ip': '51.1.2.3', 'x-forwarded-for': '51.1.2.3,51.1.2.3, 3.2.48.215' }, '51.1.2.3'],
    [{ 'cf-connecting-ip': '51.1.2.3', 'x-forwarded-for': '51.1.2.3,51.1.2.3, 99.82.169.174' }, '51.1.2.3'],
    [{ 'cf-connecting-ip': '2001:db8::1' }, '2001:db8::1'],
    [{ 'cf-connecting-ip': ' 51.1.2.3 ' }, '51.1.2.3'],
    [{ 'x-forwarded-for': '51.1.2.3, 3.2.48.215' }, 'unknown'], // no Cloudflare header: XFF is never trusted
    [{ 'cf-connecting-ip': '<script>', 'x-forwarded-for': '51.1.2.3' }, 'unknown'],
    [{ 'cf-connecting-ip': 'x'.repeat(100) }, 'unknown'],
    [{ 'x-forwarded-for': 'forged, 1.2.3.4' }, 'unknown'],
    [{}, 'unknown'],
  ])('%j → %s', (h, want) => expect(clientIp(req(h as any))).toBe(want));
  it('the rotating balancer hop (the old right-most choice) is never the answer', () => {
    const ips = ['3.2.48.215', '3.2.48.213', '99.82.169.174'].map(lb => clientIp(req({ 'cf-connecting-ip': '51.1.2.3', 'x-forwarded-for': '51.1.2.3,51.1.2.3, ' + lb })));
    expect(new Set(ips)).toEqual(new Set(['51.1.2.3']));
  });
});

describe('limitAnon (task 222 A1: memory only)', () => {
  beforeEach(() => __resetAnonForTests());
  const T = 1_800_000_000_000;
  it('allows perMin calls per route+key per minute, then refuses; a new minute starts over', () => {
    for (let i = 0; i < 3; i++) expect(limitAnon('r', 'k', 3, T + i)).toBe(true);
    expect(limitAnon('r', 'k', 3, T + 10)).toBe(false);
    expect(limitAnon('r', 'other', 3, T + 10)).toBe(true);
    expect(limitAnon('r2', 'k', 3, T + 10)).toBe(true);
    expect(limitAnon('r', 'k', 3, T + 60_000)).toBe(true);
  });
  it('perMin 0 refuses at once', () => expect(limitAnon('r', 'z', 0, T)).toBe(false));
  it(`a key-rotating flood cannot evict live counters: at ${ANON_MAX_KEYS} live keys a NEW key is refused, an old one still counts`, () => {
    for (let i = 0; i < ANON_MAX_KEYS; i++) limitAnon('r', `k${i}`, 5, T);
    expect(limitAnon('r', 'fresh', 5, T)).toBe(false);
    expect(limitAnon('r', 'k0', 5, T)).toBe(true);
    // next minute: the stale keys are dropped and new keys get in again
    expect(limitAnon('r', 'fresh', 5, T + 60_000)).toBe(true);
  });
});

describe('the narrow service-account token (OPS-T10c)', () => {
  const realDeno = (globalThis as any).Deno;
  afterEach(() => { (globalThis as any).Deno = realDeno; });
  const setEnv = (vars: Record<string, string>) => {
    (globalThis as any).Deno = { env: { get: (n: string) => vars[n] } };
  };

  it('reads CONNECTOR_DB_SERVICE_ACCOUNT, never FIREBASE_SERVICE_ACCOUNT, and caches the token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const read: string[] = [];
    (globalThis as any).Deno = { env: { get: (n: string) => { read.push(n); return n === 'CONNECTOR_DB_SERVICE_ACCOUNT' ? JSON.stringify({ client_email: 'c@x', private_key: pem }) : 'WRONG'; } } };
    __configureForTests(null);
    const f = fakeFetch(() => ({ body: { access_token: 'ya29.narrow', expires_in: 3600 } }));
    let t = 1_000_000_000_000;
    expect(await __serviceTokenForTests(f.fn as any, () => t)).toBe('ya29.narrow');
    t += 60_000;
    expect(await __serviceTokenForTests(f.fn as any, () => t)).toBe('ya29.narrow');
    expect(f.calls).toHaveLength(1);
    expect(read).toEqual(['CONNECTOR_DB_SERVICE_ACCOUNT']);
    const assertion = new URLSearchParams(String(f.calls[0].init.body)).get('assertion')!;
    const claim = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
    expect(claim.iss).toBe('c@x');
    expect(claim.scope).toContain('firebase.database');
    t += 3_400_000; // within 300 s of expiry → re-mint
    await __serviceTokenForTests(f.fn as any, () => t);
    expect(f.calls).toHaveLength(2);
  });

  it('no key configured → unavailable, nothing fetched', async () => {
    setEnv({});
    __configureForTests(null);
    const f = fakeFetch();
    await expect(__serviceTokenForTests(f.fn as any, Date.now)).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.calls).toHaveLength(0);
  });

  it('the "owner" emulator token is used only for an http loopback URL', async () => {
    setEnv({ FIREBASE_DATABASE_URL: 'https://prod.firebaseio.com' });
    __configureForTests(null);
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string) => { seen.push(url); return new Response('{}', { status: 200 }); };
    try {
      await expect(asUser('uA').get('users/uA')).rejects.toMatchObject({ code: 'unavailable' }); // no key → no token
      expect(seen.some(u => u.includes('access_token=owner'))).toBe(false);
      setEnv({ FIREBASE_DATABASE_URL: 'http://127.0.0.1:9000?ns=demo' });
      __configureForTests(null);
      await asUser('uA').get('users/uA');
      expect(seen[seen.length - 1]).toMatch(/^http:\/\/127\.0\.0\.1:9000\/users\/uA\.json\?ns=demo&access_token=owner&/);
    } finally {
      (globalThis as any).fetch = realFetch;
    }
  });
});

// ---- against the real emulator ------------------------------------------------------------------------

const EMU = process.env.CONNECTOR_EMULATOR_URL;
const NS = 'rsdb';
const emu = EMU ? describe : describe.skip;
if (!EMU) console.warn('rs-db: CONNECTOR_EMULATOR_URL not set, emulator tests SKIPPED');

/** App rules + the connector block from DESIGN §9 (svc-only, user reads own grants/made/audit). */
function testRules(): string {
  const app = readFileSync(join(__dirname, '../../../../../database.rules.json'), 'utf8');
  if (app.includes('"connector"')) return app; // ada's rules have landed: use them as they are
  const svc = "auth != null && auth.uid == 'svc:connector'";
  const own = (w: boolean) => `{ "$uid": { ".read": "auth != null && auth.uid == $uid"${w ? `, ".write": "auth != null && auth.uid == $uid && !newData.exists()"` : ''} } }`;
  const block = `"connector": { ".read": "${svc}", ".write": "${svc}", "grants": ${own(true)}, "made": ${own(true)}, "audit": ${own(true)} },`;
  return app.replace(/"rules"\s*:\s*\{/, m => `${m}\n    ${block}`);
}

emu('emulator (real rules)', () => {
  const owner = (path: string, init: RequestInit = {}) =>
    fetch(`${EMU}/${path}?ns=${NS}&access_token=owner`, init);

  beforeAll(async () => {
    const r = await fetch(`${EMU}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: testRules() });
    if (!r.ok) throw new Error(`rules load failed: ${r.status} ${await r.text()}`);
  });

  beforeEach(async () => {
    __configureForTests({ dbUrl: `${EMU}?ns=${NS}` });
    await owner('.json', { method: 'PUT', body: JSON.stringify({
      users: { uA: { familyGroupId: 'gA' }, uB: { familyGroupId: 'gB' } },
      familyGroups: {
        gA: { name: 'A', memberIds: { uA: true }, lists: { la: { name: 'A list', createdBy: 'uA' } } },
        gB: { name: 'B', memberIds: { uB: true }, lists: { lb: { name: 'B list', createdBy: 'uB' } } },
      },
    }) });
  });

  it('RS-T1b: acting as A reads family A; reading or writing family B is denied, nothing written', async () => {
    expect(await asUser('uA').get('familyGroups/gA/lists/la/name')).toBe('A list');
    await expect(asUser('uA').get('familyGroups/gB/lists')).rejects.toMatchObject({ code: 'denied' });
    await expect(asUser('uA').patch('familyGroups/gB', { 'lists/x': { name: 'pwn' } })).rejects.toMatchObject({ code: 'denied' });
    await expect(asUser('uA').put('familyGroups/gB/lists/x', { name: 'pwn' })).rejects.toMatchObject({ code: 'denied' });
    expect(await (await owner('familyGroups/gB/lists/x.json')).json()).toBeNull();
  });

  it('RS-T16a: after A is removed from memberIds, A is refused', async () => {
    await owner('familyGroups/gA/memberIds/uA.json', { method: 'DELETE' });
    await expect(asUser('uA').get('familyGroups/gA/lists')).rejects.toMatchObject({ code: 'denied' });
  });

  it('RS-T2b: subscriptionTier write as the override user is denied', async () => {
    await expect(asUser('uA').put('familyGroups/gA/subscriptionTier', 'premium')).rejects.toMatchObject({ code: 'denied' });
  });

  it('svc can use connector/, the user can read but not write their own grant', async () => {
    expect(await asSvc().put('connector/grants/uA/g1', { client_id: 'c', scopes: { 'lists:read': true } })).toBe('ok');
    expect(await asUser('uA').get('connector/grants/uA/g1/client_id')).toBe('c');
    await expect(asUser('uA').put('connector/grants/uA/g1/scopes/lists:delete', true)).rejects.toMatchObject({ code: 'denied' });
    await expect(asUser('uB').get('connector/grants/uA')).rejects.toMatchObject({ code: 'denied' });
    expect(await asUser('uA').remove('connector/grants/uA/g1')).toBe('ok');
  });

  it('push returns a key and stores the value', async () => {
    const k = await asSvc().push('connector/audit/uA', { tool: 'list_lists', result: 'ok' });
    expect(await asUser('uA').get(`connector/audit/uA/${k}/tool`)).toBe('list_lists');
  });

  it('getWithEtag + put if-match: a stale ETag gets "conflict", the current one "ok"', async () => {
    await asSvc().put('connector/codes/h1', { used: false });
    const a = await asSvc().getWithEtag<{ used: boolean }>('connector/codes/h1');
    expect(a.value).toEqual({ used: false });
    expect(await asSvc().put('connector/codes/h1', { used: true }, a.etag)).toBe('ok');
    expect(await asSvc().put('connector/codes/h1', { used: true }, a.etag)).toBe('conflict');
    expect(await asSvc().remove('connector/codes/h1', a.etag)).toBe('conflict');
    const b = await asSvc().getWithEtag('connector/codes/h1');
    expect(await asSvc().remove('connector/codes/h1', b.etag)).toBe('ok');
    expect(await asSvc().get('connector/codes/h1')).toBeNull();
  });

  it('RS-T12d (consume-once): 10 truly concurrent consumers of one record → exactly one wins', async () => {
    await asSvc().put('connector/codes/h2', { uid: 'uA' });
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      conditionalUpdate<{ uid: string }, boolean>(asSvc(), 'connector/codes/h2',
        cur => (cur ? { write: null, result: true } : { result: false }), 10).catch(() => false)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await asSvc().get('connector/codes/h2')).toBeNull();
  });

  it('RS-T12d (counter): 10 concurrent rateLimit calls count every admitted call, and the 11th+ are over a limit of 10', async () => {
    const bucket = `u_t${Date.now()}_m`;
    const res = await Promise.all(Array.from({ length: 10 }, () => rateLimit(bucket, 10, 60_000).catch(e => e)));
    const admitted = res.filter(r => r && r.ok === true).length;
    const busy = res.filter(r => r instanceof DbError).length;
    expect(admitted + busy).toBe(10);
    expect(admitted).toBeGreaterThanOrEqual(9);
    const rec = await asSvc().get<{ n: number }>(`connector/rate/${bucket}`);
    expect(rec!.n).toBe(admitted);
    const over = await rateLimit(bucket, admitted, 60_000);
    expect(over.ok).toBe(false);
    expect(over.retryAfterS).toBeGreaterThanOrEqual(1);
    expect(over.retryAfterS).toBeLessThanOrEqual(60);
  });

  it('task 222 A-ada-1: one record per bucket across windows (the rate tree cannot grow per window)', async () => {
    let t = 1_800_000_000_000;
    __configureForTests({ dbUrl: `${EMU}?ns=${NS}`, now: () => t });
    await rateLimit('u_one_m', 5, 60_000);
    await rateLimit('u_one_m', 5, 60_000);
    t += 60_000;
    expect((await rateLimit('u_one_m', 5, 60_000)).ok).toBe(true);
    t += 5 * 60_000;
    await rateLimit('u_one_m', 5, 60_000);
    const all = await asSvc().get<Record<string, unknown>>('connector/rate');
    expect(Object.keys(all!).filter(k => k.startsWith('u_one_m'))).toEqual(['u_one_m']);
    expect(all!.u_one_m).toEqual({ n: 1, window: Math.floor(t / 60_000) });
  });

  it('task 222: over the limit, a flood writes nothing more in that window', async () => {
    let t = 1_800_000_120_000;
    __configureForTests({ dbUrl: `${EMU}?ns=${NS}`, now: () => t });
    for (let i = 0; i < 3; i++) expect((await rateLimit('u_flood_m', 3, 60_000)).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect((await rateLimit('u_flood_m', 3, 60_000)).ok).toBe(false);
    expect(await asSvc().get('connector/rate/u_flood_m')).toEqual({ n: 3, window: Math.floor(t / 60_000) });
    t += 60_000;
    expect((await rateLimit('u_flood_m', 3, 60_000)).ok).toBe(true);
  });

  it('a svc attempt outside connector/ never reaches the database, even with a crafted path', async () => {
    await expect(asSvc().put('familyGroups/new', { memberIds: { 'svc:connector': true } })).rejects.toThrow(/connector\//);
    expect(await (await owner('familyGroups/new.json')).json()).toBeNull();
  });
});
