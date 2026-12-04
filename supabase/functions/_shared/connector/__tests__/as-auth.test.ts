/**
 * Task 220, authorization server (connector-auth/handler.ts). IDs refer to docs/connector/THREAT-MODEL.md.
 * The database is an in-memory stand-in that honours if-match on every write (so concurrent consumes really
 * race); the Firebase ID-token check and the CIMD fetch are injected. Real ES256 tokens and real HMAC peppers.
 */
import { webcrypto } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { MemDb, Tree } from './rs-memdb.test';

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

const ISS = 'https://shop-test.web.app';
const MCP = 'https://ref.supabase.co/functions/v1/connector-mcp';
const AUTH = 'https://ref.supabase.co/functions/v1/connector-auth';
const ORIGIN = 'https://shop-test.web.app';
const CC = 'https://claude.ai/oauth/claude-code-client-metadata';
const CAI = 'https://claude.ai/oauth/mcp-client-metadata';
const CAI_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const LOOP = 'http://127.0.0.1:53117/callback';
const ENV: Record<string, string> = {
  CONNECTOR_ISSUER: ISS, CONNECTOR_MCP_URL: MCP,
  CONNECTOR_CONSENT_ORIGINS: `${ORIGIN},https://shop-test.firebaseapp.com`,
  CONNECTOR_CLIENTS: JSON.stringify([CC, CAI]),
};
(globalThis as any).Deno = { env: { get: (n: string) => ENV[n] } };

/* eslint-disable @typescript-eslint/no-var-requires */
const H = require('../../../connector-auth/handler') as typeof import('../../../connector-auth/handler');
const T = require('../tokens') as typeof import('../tokens');
/* eslint-enable @typescript-eslint/no-var-requires */

const subtle = (globalThis as any).crypto.subtle as SubtleCrypto;
const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString('base64url');
const rnd = (n = 32) => b64u(webcrypto.getRandomValues(new Uint8Array(n)));
const sha = async (s: string) => b64u(new Uint8Array(await subtle.digest('SHA-256', Buffer.from(s))));
const pepper = (id: string) => ({ id, secret: rnd(32) });
const setPeppers = (...p: Array<{ id: string; secret: string }>) => { ENV.CONNECTOR_TOKEN_PEPPER = JSON.stringify({ keys: p }); };

beforeAll(async () => {
  const kp = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const j = (await subtle.exportKey('jwk', kp.privateKey)) as any;
  ENV.CONNECTOR_SIGNING_JWK = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d, kid: 'k1' }] });
});

/** Every write honours if-match (remove too), and reads yield, so Promise.all really interleaves. */
class RaceDb extends MemDb {
  async getWithEtag<V>(path: string) {
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 4)));
    return super.getWithEtag<V>(path);
  }
  async remove(path: string, ifMatch?: string) {
    if (ifMatch !== undefined && ifMatch !== this.etagOf(path)) return 'conflict' as const;
    return super.remove(path);
  }
}

const CC_DOC = { client_id: CC, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'] };
const CAI_DOC = { client_id: CAI, client_name: 'Claude', redirect_uris: [CAI_REDIRECT] };

async function setup(o: { tree?: Tree; docs?: Record<string, unknown>; cache?: boolean; limits?: Record<string, number> } = {}) {
  setPeppers(pepper('p1'));
  let clock = 1_800_000_000_000;
  const tree: Tree = o.tree ?? {};
  const db = new RaceDb(tree);
  if (o.cache !== false) {
    for (const d of [CC_DOC, CAI_DOC]) {
      const hex = Buffer.from(await subtle.digest('SHA-256', Buffer.from(d.client_id))).toString('hex');
      await db.put(`connector/clients/${hex}`, { doc: d, fetched_at: clock });
    }
  }
  const ids = new Map<string, { uid: string; auth_time: number }>();
  const fetched: string[] = [];
  const logs: any[] = [];
  const counts: Record<string, number> = {};
  const docs = o.docs ?? { [CC]: CC_DOC, [CAI]: CAI_DOC };
  const handler = H.createAuthHandler({
    verifyIdToken: async t => { const v = ids.get(t); if (!v) throw new Error('bad'); return v; },
    fetchCimd: async url => { fetched.push(url); if (!(url in docs)) throw new Error('down'); return docs[url]; },
    now: () => clock,
    svc: db,
    log: l => logs.push(l),
    sweepChance: 0,
    anon: (route, key, perMin) => {
      const bucket = route === 'auth-ip' ? `ip_${key}` : route === 'auth-dec' ? `dec_${key}` : route === 'auth-start' ? `st_${key}` : `${route}_${key}`;
      counts[bucket] = (counts[bucket] ?? 0) + 1;
      const l = o.limits?.[bucket.split('_')[0]] ?? perMin;
      return counts[bucket] <= l;
    },
  });
  const responses: Array<{ status: number; headers: Headers; text: string }> = [];
  const send = async (req: Request) => {
    const res = await handler(req);
    const text = await res.text();
    responses.push({ status: res.status, headers: res.headers, text });
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, json, text };
  };
  const postJson = (route: string, body: unknown, headers: Record<string, string> = {}) => send(new Request(`${AUTH}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-forwarded-for': '10.0.0.2', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  const postForm = (route: string, body: Record<string, string>, headers: Record<string, string> = {}) => send(new Request(`${AUTH}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '10.0.0.2', ...headers },
    body: new URLSearchParams(body).toString(),
  }));
  const idToken = (uid: string, ageS = 0) => { const t = rnd(24); ids.set(t, { uid, auth_time: Math.floor(clock / 1000) - ageS }); return t; };

  async function start(over: Record<string, unknown> = {}) {
    const verifier = rnd(32), nonce = rnd(32);
    const body = {
      response_type: 'code', client_id: CC, redirect_uri: LOOP, code_challenge: await sha(verifier), code_challenge_method: 'S256',
      state: 'st-1', scope: 'lists:read lists:write offline_access', resource: MCP, nonce_hash: await sha(nonce), ...over,
    };
    const r = await postJson('start', body);
    return { r, verifier, nonce, body };
  }
  async function decide(s: Awaited<ReturnType<typeof start>>, uid = 'uA', over: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    return postJson('decision', { rid: s.r.json?.rid, nonce: s.nonce, approve: true, scopes: ['lists:read', 'lists:write', 'offline_access'], ...over },
      { Authorization: `Bearer ${idToken(uid)}`, ...headers });
  }
  async function authorize(uid = 'uA', startOver: Record<string, unknown> = {}, decideOver: Record<string, unknown> = {}) {
    const s = await start(startOver);
    const d = await decide(s, uid, decideOver);
    const url = new URL(d.json?.redirect ?? 'x:/');
    return { s, d, url, code: url.searchParams.get('code') ?? '', verifier: s.verifier, redirect: String(s.body.redirect_uri), client: String(s.body.client_id) };
  }
  const tokenFor = (a: Awaited<ReturnType<typeof authorize>>, over: Record<string, string> = {}) => postForm('token', {
    grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: a.redirect, client_id: a.client, resource: MCP, ...over,
  });
  const refresh = (token: string, client = CC) => postForm('token', { grant_type: 'refresh_token', refresh_token: token, client_id: client });
  const grants = (uid = 'uA') => (tree.connector?.grants?.[uid] ?? {}) as Record<string, any>;
  const send2 = (form: string) => send(new Request(`${AUTH}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '10.0.0.2' }, body: form }));
  return {
    send, send2, tree, db, ids, fetched, logs, counts, responses, postJson, postForm, idToken, start, decide, authorize, tokenFor, refresh, grants,
    tick: (ms: number) => { clock += ms; }, now: () => clock,
  };
}
type Env = Awaited<ReturnType<typeof setup>>;
async function connect(e: Env, uid = 'uA', over: Record<string, unknown> = {}) {
  const a = await e.authorize(uid, {}, over);
  const t = await e.tokenFor(a);
  const gid = Object.keys(e.grants(uid)).find(g => t.json?.refresh_token?.startsWith(`${g}.`)) ??
    (t.json?.access_token ? JSON.parse(Buffer.from(t.json.access_token.split('.')[1], 'base64url').toString()).gid : '');
  return { a, t, gid, access: t.json?.access_token as string, refresh: t.json?.refresh_token as string };
}

// ---------------------------------------------------------------------------------------------------------
describe('happy path', () => {
  it('start → decision → token gives an ES256 access token for the grant, scope without offline_access', async () => {
    const e = await setup();
    const a = await e.authorize();
    expect(a.s.r.status).toBe(200);
    expect(a.s.r.json).toEqual({ rid: expect.any(String), client_name: 'Claude Code', redirect_host: '127.0.0.1', loopback: true,
      scopes: ['lists:read', 'lists:write', 'offline_access'] });
    expect(a.d.status).toBe(200);
    expect(a.url.origin + a.url.pathname).toBe(LOOP);
    expect(a.url.searchParams.get('state')).toBe('st-1');
    expect(a.url.searchParams.get('iss')).toBe(ISS);
    const t = await e.tokenFor(a);
    expect(t.status).toBe(200);
    expect(t.json).toEqual({ access_token: expect.any(String), token_type: 'Bearer', expires_in: 600, scope: 'lists:read lists:write', refresh_token: expect.any(String) });
    const c = await T.verifyAccessToken(t.json.access_token, e.now());
    const [gid] = Object.keys(e.grants());
    expect(c).toMatchObject({ sub: 'uA', gid, client_id: CC, scope: 'lists:read lists:write', iss: ISS, aud: MCP });
    expect(e.grants()[gid]).toEqual({ client_id: CC, client_name: 'Claude Code', scopes: { 'lists:read': true, 'lists:write': true }, created_at: e.now() });
  });

  it('claude.ai client: exact callback, not loopback', async () => {
    const e = await setup();
    const a = await e.authorize('uA', { client_id: CAI, redirect_uri: CAI_REDIRECT });
    expect(a.s.r.json).toMatchObject({ client_name: 'Claude', redirect_host: 'claude.ai', loopback: false });
    expect(a.url.origin + a.url.pathname).toBe(CAI_REDIRECT);
    expect((await e.tokenFor(a)).status).toBe(200);
  });

  it('without offline_access: no refresh token and no refresh record', async () => {
    const e = await setup();
    const a = await e.authorize('uA', { scope: 'lists:read' }, { scopes: ['lists:read'] });
    const t = await e.tokenFor(a);
    expect(t.status).toBe(200);
    expect(t.json.refresh_token).toBeUndefined();
    expect(e.tree.connector.refresh).toBeUndefined();
  });

  it('missing scope asks for lists:read only; unknown scope and offline_access alone are refused', async () => {
    const e = await setup();
    expect((await e.start({ scope: undefined })).r.json.scopes).toEqual(['lists:read']);
    expect((await e.start({ scope: 'lists:read admin' })).r.json).toMatchObject({ error: 'invalid_scope' });
    expect((await e.start({ scope: 'offline_access' })).r.json).toMatchObject({ error: 'invalid_scope' });
  });

  it('Deny → redirect with error=access_denied, state and iss; no grant, no code', async () => {
    const e = await setup();
    const s = await e.start();
    const d = await e.decide(s, 'uA', { approve: false });
    const u = new URL(d.json.redirect);
    expect([u.searchParams.get('error'), u.searchParams.get('state'), u.searchParams.get('iss'), u.searchParams.get('code')]).toEqual(['access_denied', 'st-1', ISS, null]);
    expect(e.grants()).toEqual({});
    expect(e.tree.connector.codes).toBeUndefined();
  });

  it('ticked scopes must be among those asked for, and include a list scope', async () => {
    const e = await setup();
    const s = await e.start({ scope: 'lists:read offline_access' });
    expect((await e.decide(s, 'uA', { scopes: ['lists:read', 'lists:delete'] })).json).toMatchObject({ error: 'invalid_scope' });
    expect((await e.decide(s, 'uA', { scopes: ['offline_access'] })).json).toMatchObject({ error: 'invalid_scope' });
    expect((await e.decide(s, 'uA', { scopes: ['lists:read'] })).status).toBe(200); // a refused tick did not consume it
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T5 codes', () => {
  it('resource (RFC 8707) other than our MCP URL → invalid_target at /start; absent is fine', async () => {
    const e = await setup();
    expect((await e.start({ resource: 'https://evil.example/mcp' })).r.json.error).toBe('invalid_target');
    expect((await e.start({ resource: `${MCP}/` })).r.json.error).toBe('invalid_target');
    expect((await e.start({ resource: undefined })).r.status).toBe(200);
  });

  it('AS-T5a: no challenge, plain, or a malformed challenge → refused, nothing stored', async () => {
    const e = await setup();
    for (const over of [{ code_challenge: undefined }, { code_challenge_method: 'plain' }, { code_challenge_method: undefined }, { code_challenge: 'short' }]) {
      const s = await e.start(over);
      expect(s.r.status).toBe(400);
    }
    expect(e.tree.connector.pending).toBeUndefined();
  });

  it('AS-T5b/T17a: wrong or missing verifier → invalid_grant, and the grant it made is removed', async () => {
    for (const over of [{ code_verifier: rnd(32) }, { code_verifier: '' }]) {
      const e = await setup();
      const a = await e.authorize();
      const t = await e.tokenFor(a, over);
      expect([t.status, t.json.error]).toEqual([400, 'invalid_grant']);
      expect(e.grants()).toEqual({});
      expect((await e.tokenFor(a)).json.error).toBe('invalid_grant'); // and the code is spent
    }
  });

  it('AS-T5c: second use → invalid_grant and the grant (with its refresh record) is revoked', async () => {
    const e = await setup();
    const a = await e.authorize();
    const t = await e.tokenFor(a);
    expect(t.status).toBe(200);
    const again = await e.tokenFor(a);
    expect([again.status, again.json.error]).toEqual([400, 'invalid_grant']);
    expect(e.grants()).toEqual({});
    expect(e.tree.connector.refresh ?? {}).toEqual({});
    expect((await e.refresh(t.json.refresh_token)).json.error).toBe('invalid_grant');
  });

  it('AS-T5d: different redirect_uri, client_id or resource at /token → refused', async () => {
    for (const over of [{ redirect_uri: 'http://127.0.0.1:1/callback' }, { client_id: CAI }, { resource: 'https://evil.example/mcp' }]) {
      const e = await setup();
      const a = await e.authorize();
      const t = await e.tokenFor(a, over);
      expect([t.status, t.json.error]).toEqual([400, 'invalid_grant']);
      expect(e.grants()).toEqual({});
    }
  });

  it('AS-T5e: a code at 61 s is refused; at 59 s it works', async () => {
    const e = await setup();
    const a = await e.authorize();
    e.tick(61_000);
    expect((await e.tokenFor(a)).json.error).toBe('invalid_grant');
    const e2 = await setup();
    const b = await e2.authorize();
    e2.tick(59_000);
    expect((await e2.tokenFor(b)).status).toBe(200);
  });

  it('codes are stored only under their hash, and an unknown code is refused without touching grants', async () => {
    const e = await setup();
    const a = await e.authorize();
    expect(Object.keys(e.tree.connector.codes)).toEqual([await sha(a.code)]);
    const t = await e.tokenFor(a, { code: rnd(32) });
    expect(t.json.error).toBe('invalid_grant');
    expect(Object.keys(e.grants())).toHaveLength(1);
  });

  it('a user who disconnects between consent and /token gets no token', async () => {
    const e = await setup();
    const a = await e.authorize();
    delete e.tree.connector.grants.uA;
    expect((await e.tokenFor(a)).json.error).toBe('invalid_grant');
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T6/T7 clients and redirects', () => {
  it('AS-T6a: unknown client_id → error, no redirect, no fetch', async () => {
    const e = await setup();
    const s = await e.start({ client_id: 'https://evil.example/cimd' });
    expect([s.r.status, s.r.json.error]).toEqual([400, 'invalid_client']);
    expect(s.r.headers.get('location')).toBeNull();
    expect(JSON.stringify(s.r.json)).not.toContain('evil');
    expect(e.fetched).toEqual([]);
  });

  it('AS-T6a2: a refused client_id is logged as scheme + host + path only, so a new client can be learned', async () => {
    const e = await setup();
    await e.start({ client_id: 'https://user:pw@new.example:8443/oauth/meta?session=SECRET#frag' });
    const line = e.logs.find(l => l.refused_client !== undefined);
    expect(line).toMatchObject({ route: 'start', refused_client: 'https://new.example:8443/oauth/meta' });
    expect(JSON.stringify(e.logs)).not.toMatch(/SECRET|pw@|frag/);
    const allowed = await setup();
    await allowed.start();
    expect(allowed.logs.some(l => l.refused_client !== undefined)).toBe(false);
  });

  it('clientIdForLog: caps, refuses non-web and junk, masks odd characters', () => {
    expect(H.clientIdForLog(`https://a.example/${'x'.repeat(300)}`)).toHaveLength(120);
    expect(H.clientIdForLog('ftp://a.example/x')).toBe('(not a web URL)');
    expect(H.clientIdForLog('data:text/plain,x')).toBe('(not a web URL)');
    expect(H.clientIdForLog('not a url')).toBe('(not a URL)');
    expect(H.clientIdForLog(42)).toBe('(not a string)');
    expect(H.clientIdForLog('https://a.example/p%20q')).toBe('https://a.example/p%20q');
    expect(H.clientIdForLog('http://127.0.0.1:3/cb')).toBe('http://127.0.0.1:3/cb');
  });

  it('AS-T6b: an allow-listed client with a redirect not in its document → refused', async () => {
    const e = await setup({ cache: false, docs: { [CAI]: { ...CAI_DOC, redirect_uris: ['https://claude.ai/other'] } } });
    expect((await e.start({ client_id: CAI, redirect_uri: CAI_REDIRECT })).r.status).toBe(400);
    const e2 = await setup({ cache: false, docs: { [CC]: { ...CC_DOC, redirect_uris: ['http://localhost/callback'] } } });
    expect((await e2.start({ redirect_uri: 'http://127.0.0.1:5000/callback' })).r.status).toBe(400);
    expect((await e2.start({ redirect_uri: 'http://localhost:5000/callback' })).r.status).toBe(200);
  });

  it('AS-T6c: a CIMD document whose client_id differs is refused and never cached', async () => {
    const e = await setup({ cache: false, docs: { [CC]: { ...CC_DOC, client_id: 'https://evil.example/cimd' } } });
    expect((await e.start()).r.json.error).toBe('invalid_client');
    expect(e.tree.connector?.clients).toBeUndefined();
  });

  it('AS-T6d: fetches only allow-listed URLs; fresh cache → no fetch; stale → refetch; host down → last good copy', async () => {
    const e = await setup();
    await e.start();
    expect(e.fetched).toEqual([]);
    e.tick(3_600_001);
    await e.start();
    expect(e.fetched).toEqual([CC]);
    const e2 = await setup({ docs: {} });
    e2.tick(3_600_001);
    expect((await e2.start()).r.status).toBe(200);
    expect(e2.fetched).toEqual([CC]);
    const e3 = await setup({ cache: false, docs: {} });
    expect((await e3.start()).r.json.error).toBe('invalid_client');
  });

  it('AS-T6e: no registration endpoint; /register and other paths → 404', async () => {
    const meta = JSON.parse(readFileSync(join(__dirname, '../../../../../hosting/.well-known/oauth-authorization-server'), 'utf8'));
    expect(meta.registration_endpoint).toBeUndefined();
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(meta.token_endpoint_auth_methods_supported).toEqual(['none']);
    const e = await setup();
    for (const p of ['register', 'authorize', '', 'token/x']) expect((await e.postForm(p, {})).status).toBe(404);
  });

  it('AS-T7a: every bad redirect is an error, never a redirect', async () => {
    const bad = ['https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback/../x',
      'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai@evil.example/', 'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback?x=1', 'https://claude.ai/api/mcp/auth_callback#f', 'https://claude.ai:443/api/mcp/auth_callback'];
    const badLoop = ['http://localhost.evil.example/callback', 'https://127.0.0.1/callback', 'http://127.0.0.1:1/callback/../callback',
      'http://user@127.0.0.1/callback', 'http://127.0.0.1/other', 'http://[::1]/callback', 'http://127.0.0.2/callback', 'http://127.0.0.1:5/callback?a', 'http://LOCALHOST/callback'];
    const e = await setup({ limits: { st: 100 } }); // 19 starts from one IP: not what this test is about
    for (const r of bad) {
      const s = await e.start({ client_id: CAI, redirect_uri: r });
      expect([r, s.r.status]).toEqual([r, 400]);
    }
    for (const r of [...badLoop, CAI_REDIRECT]) {
      const s = await e.start({ redirect_uri: r });
      expect([r, s.r.status]).toEqual([r, 400]);
    }
    // loopback only for Claude Code's client
    expect((await e.start({ client_id: CAI, redirect_uri: LOOP })).r.status).toBe(400);
    // …even when that client's own document lists a loopback address
    const e2 = await setup({ cache: false, docs: { [CAI]: { ...CAI_DOC, redirect_uris: [CAI_REDIRECT, 'http://127.0.0.1/callback', LOOP] } } });
    expect((await e2.start({ client_id: CAI, redirect_uri: LOOP })).r.status).toBe(400);
    expect((await e2.start({ client_id: CAI, redirect_uri: CAI_REDIRECT })).r.status).toBe(200);
    expect(e.tree.connector.pending).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T8 consent binding', () => {
  it('AS-T8a: no, unknown or stale ID token → 401; the pending request survives for a fresh sign-in', async () => {
    const e = await setup();
    const s = await e.start();
    expect((await e.decide(s, 'uA', {}, { Authorization: '' })).status).toBe(401);
    expect((await e.decide(s, 'uA', {}, { Authorization: 'Bearer forged' })).json).toMatchObject({ error: 'invalid_token' });
    const stale = await e.postJson('decision', { rid: s.r.json.rid, nonce: s.nonce, approve: true, scopes: ['lists:read'] },
      { Authorization: `Bearer ${e.idToken('uA', 601)}` });
    expect([stale.status, stale.json.error]).toEqual([401, 'login_required']);
    expect((await e.decide(s)).status).toBe(200);
  });

  it('AS-T8a: an ID token for an unsafe uid (svc:connector, slashes) is refused', async () => {
    const e = await setup();
    for (const uid of ['svc:connector', 'a/b', 'x'.repeat(129)]) {
      const s = await e.start();
      expect((await e.decide(s, uid)).status).toBe(401);
    }
  });

  it('AS-T8b: valid ID token and rid but a wrong or missing nonce (forwarded link) → refused, not consumed', async () => {
    const e = await setup();
    const s = await e.start();
    for (const nonce of [rnd(32), undefined, '']) {
      const d = await e.decide(s, 'uB', { nonce });
      expect(d.status).toBe(400);
    }
    expect(e.grants('uB')).toEqual({});
    expect((await e.decide(s, 'uA')).status).toBe(200);
  });

  it('AS-T8c: the same rid twice → the second is refused', async () => {
    const e = await setup();
    const s = await e.start();
    expect((await e.decide(s)).status).toBe(200);
    expect((await e.decide(s)).status).toBe(400);
    expect(Object.keys(e.grants())).toHaveLength(1);
  });

  it('AS-T8d: rid at 10 min + 1 ms → refused and swept', async () => {
    const e = await setup();
    const s = await e.start();
    e.tick(600_001);
    expect((await e.decide(s)).status).toBe(400);
    expect(e.tree.connector.pending ?? {}).toEqual({});
  });

  it('rid is stored only under its hash; pending holds the nonce hash, never the nonce', async () => {
    const e = await setup();
    const s = await e.start();
    const [key] = Object.keys(e.tree.connector.pending);
    expect(key).toBe(await sha(s.r.json.rid));
    expect(JSON.stringify(e.tree)).not.toContain(s.nonce);
    expect(JSON.stringify(e.tree)).not.toContain(s.r.json.rid);
  });

  it('AS-T8f: another Origin gets 403 and no CORS; the consent origins get exact CORS; token/revoke never send CORS', async () => {
    const e = await setup();
    for (const route of ['start', 'decision', 'grant-scopes']) {
      for (const origin of ['https://evil.example', '', 'null', 'https://shop-test.web.app.evil.example']) {
        const r = await e.postJson(route, {}, { Origin: origin });
        expect([route, origin, r.status]).toEqual([route, origin, 403]);
        expect([...r.headers.keys()].filter(k => k.startsWith('access-control'))).toEqual([]);
      }
      const pre = await e.postJson(route, {}, {});
      expect(pre.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      const opt = await e.postJson(route, {}, { Origin: 'https://shop-test.firebaseapp.com' });
      expect(opt.headers.get('access-control-allow-origin')).toBe('https://shop-test.firebaseapp.com');
      expect(opt.headers.get('vary')).toBe('Origin');
    }
    const pf = await (async () => {
      const h = H.createAuthHandler({ verifyIdToken: async () => { throw new Error('x'); }, fetchCimd: async () => ({}), svc: new MemDb({}), anon: () => true, log: () => {} });
      return h(new Request(`${AUTH}/start`, { method: 'OPTIONS', headers: { Origin: ORIGIN } }));
    })();
    expect(pf.status).toBe(204);
    expect(pf.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type');
    const a = await e.authorize();
    const t = await e.tokenFor(a);
    const t2 = await e.postForm('token', { grant_type: 'refresh_token', refresh_token: t.json.refresh_token, client_id: CC }, { Origin: ORIGIN });
    const rv = await e.postForm('revoke', { token: 'junk' }, { Origin: ORIGIN });
    for (const r of [t, t2, rv]) expect([...r.headers.keys()].filter(k => k.startsWith('access-control'))).toEqual([]);
  });

  it('AS-T8g: a forwarded authorize request completed by a victim sends the code only to the validated redirect', async () => {
    const e = await setup();
    const s = await e.start({ client_id: CAI, redirect_uri: CAI_REDIRECT, state: 'attacker-state' });
    const d = await e.decide(s, 'uVictim');
    expect(new URL(d.json.redirect).origin + new URL(d.json.redirect).pathname).toBe(CAI_REDIRECT);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T4 refresh tokens', () => {
  it('rotation: a new refresh each time, same grant, access scope narrowed to the grant', async () => {
    const e = await setup();
    const c = await connect(e);
    const r1 = await e.refresh(c.refresh);
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(c.refresh);
    expect(r1.json.refresh_token.startsWith(`${c.gid}.`)).toBe(true);
    e.tree.connector.grants.uA[c.gid].scopes = { 'lists:read': true };
    e.tick(31_000);
    const r2 = await e.refresh(r1.json.refresh_token);
    expect(r2.json.scope).toBe('lists:read');
    expect((await T.verifyAccessToken(r2.json.access_token, e.now())).scope).toBe('lists:read');
  });

  it('AS-T4a: no raw token, code, rid or nonce anywhere in the database', async () => {
    const e = await setup();
    const c = await connect(e);
    const r1 = await e.refresh(c.refresh);
    const dump = JSON.stringify(e.tree);
    for (const secret of [c.refresh, r1.json.refresh_token, c.a.code, c.access, r1.json.access_token, c.a.s.nonce, c.a.s.r.json.rid,
      c.refresh.split('.')[1], r1.json.refresh_token.split('.')[1]]) {
      expect(dump).not.toContain(secret);
    }
  });

  it('AS-T4b: reuse of a rotated token after 30 s → invalid_grant, grant and record gone', async () => {
    const e = await setup();
    const c = await connect(e);
    const r1 = await e.refresh(c.refresh);
    e.tick(30_001);
    expect((await e.refresh(c.refresh)).json.error).toBe('invalid_grant');
    expect(e.grants()).toEqual({});
    expect(e.tree.connector.refresh ?? {}).toEqual({});
    expect((await e.refresh(r1.json.refresh_token)).json.error).toBe('invalid_grant');
  });

  it('AS-T4c: two truly concurrent refreshes with one token → both 200 with the same successor', async () => {
    const e = await setup();
    const c = await connect(e);
    const [x, y] = await Promise.all([e.refresh(c.refresh), e.refresh(c.refresh)]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(x.json.refresh_token).toBe(y.json.refresh_token);
    expect((await e.refresh(x.json.refresh_token)).status).toBe(200);
  });

  it('inside the grace window, a successor that was itself rotated is refused without revoking', async () => {
    const e = await setup();
    const c = await connect(e);
    const r1 = await e.refresh(c.refresh);
    const r2 = await e.refresh(r1.json.refresh_token);
    expect((await e.refresh(c.refresh)).json.error).toBe('invalid_grant');
    expect((await e.refresh(r2.json.refresh_token)).status).toBe(200);
  });

  it('AS-T4d: refresh with another client_id → invalid_grant, the token still works for its own client', async () => {
    const e = await setup();
    const c = await connect(e);
    expect((await e.refresh(c.refresh, CAI)).json.error).toBe('invalid_grant');
    expect((await e.postForm('token', { grant_type: 'refresh_token', refresh_token: c.refresh })).status).toBe(400);
    expect((await e.refresh(c.refresh)).status).toBe(200);
  });

  it('AS-T4e: idle 30 days → invalid_grant and grant gone; 29 days is fine', async () => {
    const e = await setup();
    const c = await connect(e);
    e.tick(29 * 86_400_000);
    const r1 = await e.refresh(c.refresh);
    expect(r1.status).toBe(200);
    e.tick(30 * 86_400_000 + 1);
    expect((await e.refresh(r1.json.refresh_token)).json.error).toBe('invalid_grant');
    expect(e.grants()).toEqual({});
  });

  it('AS-T4e: absolute 180 days even when used every 20 days', async () => {
    const e = await setup();
    const c = await connect(e);
    let rt = c.refresh;
    for (let i = 0; i < 9; i++) { e.tick(20 * 86_400_000); const r = await e.refresh(rt); expect(r.status).toBe(200); rt = r.json.refresh_token; }
    e.tick(1 + 86_400_000);
    expect((await e.refresh(rt)).json.error).toBe('invalid_grant');
  });

  it('malformed refresh tokens and unknown grants → invalid_grant, nothing revoked', async () => {
    const e = await setup();
    const c = await connect(e);
    for (const t of ['', 'abc', `${c.gid}.${rnd(32)}`, `${c.gid}.${rnd(32)}x`, `../${c.gid}.${rnd(32)}`, `${rnd(16)}.${rnd(32)}`]) {
      expect((await e.refresh(t)).status).toBe(400);
    }
    expect(Object.keys(e.grants())).toEqual([c.gid]);
  });

  it('AS-T19b: two-slot pepper — an old-pepper token refreshes during the overlap, fails after removal', async () => {
    const e = await setup();
    const old = pepper('pOld');
    setPeppers(old);
    const c = await connect(e);
    const c2 = await connect(e);
    const nu = pepper('pNew');
    setPeppers(nu, old);
    const r = await e.refresh(c.refresh);
    expect(r.status).toBe(200);
    expect(e.tree.connector.refresh[c.gid].pepper_id).toBe('pNew');
    setPeppers(nu);
    expect((await e.refresh(c2.refresh)).json.error).toBe('invalid_grant');
    e.tick(31_000);
    expect((await e.refresh(r.json.refresh_token)).status).toBe(200);
  });

  it('a pepper shorter than 32 bytes or missing → 500 server_error, nothing leaked', async () => {
    const e = await setup();
    const a = await e.authorize();
    ENV.CONNECTOR_TOKEN_PEPPER = JSON.stringify({ keys: [{ id: 'p', secret: rnd(16) }] });
    const t = await e.tokenFor(a);
    expect([t.status, t.json]).toEqual([500, { error: 'server_error' }]);
    delete ENV.CONNECTOR_TOKEN_PEPPER;
    expect((await e.refresh(`${rnd(16)}.${rnd(32)}`)).status).toBe(500);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T12 races', () => {
  // Exactly one call consumes the code. Every other one is a second use, which revokes the grant (AS-T5c), so
  // the winner's token may already be dead by the time it returns: at most one token, never two.
  it('AS-T12a: 10 concurrent /token calls with one code → at most one token, the rest invalid_grant, grant revoked', async () => {
    const e = await setup();
    const a = await e.authorize();
    const rs = await Promise.all(Array.from({ length: 10 }, () => e.tokenFor(a)));
    expect(rs.filter(r => r.status === 200).length).toBeLessThanOrEqual(1);
    expect(rs.filter(r => r.json?.error === 'invalid_grant').length).toBeGreaterThanOrEqual(9);
    expect(e.grants()).toEqual({});
  });

  it('AS-T12b: concurrent decisions on one rid → one grant, one code', async () => {
    const e = await setup();
    const s = await e.start();
    const rs = await Promise.all(Array.from({ length: 6 }, () => e.decide(s)));
    expect(rs.filter(r => r.status === 200)).toHaveLength(1);
    expect(Object.keys(e.grants())).toHaveLength(1);
    expect(Object.keys(e.tree.connector.codes)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T15 revoking', () => {
  it('AS-T15b: revoke with the refresh token → grant and record gone, refresh fails', async () => {
    const e = await setup();
    const c = await connect(e);
    const r = await e.postForm('revoke', { token: c.refresh, token_type_hint: 'refresh_token', client_id: CC });
    expect([r.status, r.json]).toEqual([200, {}]);
    expect(e.grants()).toEqual({});
    expect((await e.refresh(c.refresh)).json.error).toBe('invalid_grant');
  });

  it('AS-T15b: revoke with the access token, or with the rotated-out refresh token → grant gone', async () => {
    const e = await setup();
    const c = await connect(e);
    expect((await e.postForm('revoke', { token: c.access })).status).toBe(200);
    expect(e.grants()).toEqual({});
    const d = await connect(e);
    await e.refresh(d.refresh);
    await e.postForm('revoke', { token: d.refresh });
    expect(e.grants()).toEqual({});
  });

  it('revoke never acts on junk, a wrong client, a forged token for a known gid, or another user', async () => {
    const e = await setup();
    const c = await connect(e);
    const b = await connect(e, 'uB');
    for (const body of [{ token: 'junk' }, { token: c.refresh, client_id: CAI }, { token: `${c.gid}.${rnd(32)}` }, { token: c.access, client_id: CAI },
      { token: `${c.access.slice(0, -4)}AAAA` }]) {
      const r = await e.postForm('revoke', body);
      expect(r.status).toBe(200);
    }
    expect(Object.keys(e.grants())).toEqual([c.gid]);
    expect(Object.keys(e.grants('uB'))).toEqual([b.gid]);
    expect((await e.postForm('revoke', {})).status).toBe(400);
  });

  it('AS-T15c: grant-scopes removes but never adds, and only on the caller\'s own grant', async () => {
    const e = await setup();
    const c = await connect(e);
    const as = (uid: string, body: unknown) => e.postJson('grant-scopes', body, { Authorization: `Bearer ${e.idToken(uid, 99_999)}` });
    expect((await as('uA', { gid: c.gid, scopes: ['lists:read', 'lists:delete'] })).status).toBe(403);
    expect((await as('uB', { gid: c.gid, scopes: ['lists:read'] })).status).toBe(404);
    expect((await as('uA', { gid: c.gid, scopes: ['lists:read', 'admin'] })).status).toBe(400);
    expect((await as('uA', { gid: '../x', scopes: [] })).status).toBe(400);
    expect(e.grants()[c.gid].scopes).toEqual({ 'lists:read': true, 'lists:write': true });
    const ok = await as('uA', { gid: c.gid, scopes: ['lists:read'] });
    expect([ok.status, ok.json]).toEqual([200, { scopes: ['lists:read'] }]);
    expect(e.grants()[c.gid].scopes).toEqual({ 'lists:read': true });
    expect((await as('uA', { gid: c.gid, scopes: ['lists:read', 'lists:write'] })).status).toBe(403);
    expect((await e.postJson('grant-scopes', { gid: c.gid, scopes: [] })).status).toBe(401);
  });

  it('grant-scopes never re-creates a grant deleted meanwhile', async () => {
    const e = await setup();
    const c = await connect(e);
    delete e.tree.connector.grants.uA;
    expect((await e.postJson('grant-scopes', { gid: c.gid, scopes: [] }, { Authorization: `Bearer ${e.idToken('uA')}` })).status).toBe(404);
    expect(e.grants()).toEqual({});
  });

  it('refresh after the user deleted the grant (Disconnect) → invalid_grant and the orphan record removed', async () => {
    const e = await setup();
    const c = await connect(e);
    delete e.tree.connector.grants.uA[c.gid];
    expect((await e.refresh(c.refresh)).json.error).toBe('invalid_grant');
    expect(e.tree.connector.refresh[c.gid]).toBeUndefined();
  });
});

describe('activity log (CONTRACT Interface B: AS appends on consent, revoke, reuse)', () => {
  const log = (e: Env, uid = 'uA') => Object.values(e.tree.connector?.audit?.[uid] ?? {}) as any[];

  it('consent, replay, token reuse, revoke, replaced and Disconnect each leave one entry; no secrets in any', async () => {
    const e = await setup();
    const c = await connect(e);
    expect(log(e)).toEqual([{ at: e.now(), gid: c.gid, client_name: 'Claude Code', tool: 'connect', result: 'ok' }]);
    await e.tokenFor(c.a);
    expect(log(e).map(x => [x.tool, x.result, x.gid])).toEqual([['connect', 'ok', c.gid], ['code_reuse', 'revoked', c.gid]]);
    const d = await connect(e);
    await e.refresh(d.refresh);
    e.tick(31_000);
    await e.refresh(d.refresh);
    expect(log(e).slice(-1)[0]).toMatchObject({ tool: 'token_reuse', result: 'revoked', gid: d.gid, client_name: 'Claude Code' });
    const f = await connect(e);
    await e.postForm('revoke', { token: f.refresh });
    expect(log(e).slice(-1)[0]).toMatchObject({ tool: 'revoke', result: 'revoked', gid: f.gid });
    const dump = JSON.stringify(log(e));
    for (const sct of [c.a.code, d.refresh, f.refresh, f.access, '10.0.0.2']) expect(dump).not.toContain(sct);
    expect(log(e, 'uB')).toEqual([]);
  });

  it('the 6th consent logs the replaced connection', async () => {
    const e = await setup();
    const cs = [];
    for (let i = 0; i < 6; i++) { cs.push(await connect(e)); e.tick(1000); }
    expect(log(e).filter(x => x.tool === 'replaced').map(x => x.gid)).toEqual([cs[0].gid]);
  });

  it('a failed verifier or an expired code (no token ever issued) removes the grant without a reuse entry', async () => {
    const e = await setup();
    const a = await e.authorize();
    await e.tokenFor(a, { code_verifier: rnd(32) });
    expect(log(e).map(x => x.tool)).toEqual(['connect']);
  });

  it('linus #16549: unticking every permission is a Disconnect — grant and refresh record gone, logged', async () => {
    const e = await setup();
    const c = await connect(e);
    const r = await e.postJson('grant-scopes', { gid: c.gid, scopes: [] }, { Authorization: `Bearer ${e.idToken('uA')}` });
    expect([r.status, r.json]).toEqual([200, { scopes: [] }]);
    expect(e.grants()).toEqual({});
    expect(e.tree.connector.refresh?.[c.gid]).toBeUndefined();
    expect(log(e).slice(-1)[0]).toMatchObject({ tool: 'disconnect', result: 'ok', gid: c.gid });
    expect((await e.refresh(c.refresh)).json.error).toBe('invalid_grant');
  });

  it('removing one permission is logged and keeps the refresh record', async () => {
    const e = await setup();
    const c = await connect(e);
    await e.postJson('grant-scopes', { gid: c.gid, scopes: ['lists:read'] }, { Authorization: `Bearer ${e.idToken('uA')}` });
    expect(log(e).slice(-1)[0]).toMatchObject({ tool: 'permissions', result: 'ok' });
    expect(e.tree.connector.refresh[c.gid]).toBeDefined();
  });

  it('a failing log write never fails the revoke', async () => {
    const e = await setup();
    const c = await connect(e);
    const push = e.db.push.bind(e.db);
    e.db.push = async () => { throw new Error('down'); };
    expect((await e.postForm('revoke', { token: c.refresh })).status).toBe(200);
    expect(e.grants()).toEqual({});
    e.db.push = push;
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T21 grants per user', () => {
  it('AS-T21a: two consents → two grants, both refresh tokens work', async () => {
    const e = await setup();
    const x = await connect(e);
    const y = await connect(e);
    expect(Object.keys(e.grants()).sort()).toEqual([x.gid, y.gid].sort());
    expect((await e.refresh(x.refresh)).status).toBe(200);
    expect((await e.refresh(y.refresh)).status).toBe(200);
  });

  it('AS-T21b: the 6th consent revokes the oldest grant and its refresh record', async () => {
    const e = await setup();
    const cs = [];
    for (let i = 0; i < 6; i++) { cs.push(await connect(e)); e.tick(1000); }
    const left = Object.keys(e.grants());
    expect(left).toHaveLength(5);
    expect(left).not.toContain(cs[0].gid);
    expect(e.tree.connector.refresh[cs[0].gid]).toBeUndefined();
    expect((await e.refresh(cs[0].refresh)).json.error).toBe('invalid_grant');
    expect((await e.refresh(cs[1].refresh)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('T13/T14 leaks, headers, limits', () => {
  it('AS-T13b: every response carries Cache-Control: private, no-store', async () => {
    const e = await setup({ limits: { dec: 0 } });
    await e.authorize();                                                   // 200 start, 429 decision
    await e.postForm('nope', {});                                          // 404
    await e.send(new Request(`${AUTH}/token`));                            // 405
    await e.postForm('token', { grant_type: 'password' });                 // 400
    await e.postJson('start', 'x'.repeat(17 * 1024));                      // 413
    await e.postJson('start', {}, { Origin: 'https://evil.example' });     // 403
    await e.postJson('grant-scopes', {});                                  // 401
    ENV.CONNECTOR_TOKEN_PEPPER = '{';
    await e.refresh(`${rnd(16)}.${rnd(32)}`);                              // 500
    const statuses = new Set(e.responses.map(r => r.status));
    for (const s of [200, 400, 401, 403, 404, 405, 413, 429, 500]) expect([s, statuses.has(s)]).toEqual([s, true]);
    for (const r of e.responses) expect(r.headers.get('cache-control')).toBe('private, no-store');
  });

  it('AS-T13a: errors and logs never carry tokens, codes, nonces, the pepper or a uid', async () => {
    const e = await setup();
    const c = await connect(e);
    await e.tokenFor(c.a);                                  // replay
    await e.refresh(c.refresh);
    await e.refresh(`${c.gid}.${rnd(32)}`);
    await e.postJson('decision', { rid: 'x', nonce: c.a.s.nonce, approve: true, scopes: ['lists:read'] }, { Authorization: `Bearer ${e.idToken('uA')}` });
    const out = JSON.stringify(e.logs) + e.responses.map(r => r.text).join('');
    const p = JSON.parse(ENV.CONNECTOR_TOKEN_PEPPER).keys[0].secret;
    const afterFirst = JSON.stringify(e.logs) + e.responses.slice(3).map(r => r.text).join('');
    for (const s of [c.a.code, c.a.s.nonce, p, c.refresh.split('.')[1], 'uA', 'eyJ']) expect([s, afterFirst.includes(s)]).toEqual([s, false]);
    expect(JSON.stringify(e.logs)).not.toContain(c.access);
    expect(out).not.toContain(p);
  });

  it('AS-T14d: the 11th decision a minute from one IP → 429 with Retry-After', async () => {
    const e = await setup({ limits: { st: 100 } });
    const rs = [];
    for (let i = 0; i < 11; i++) { const s = await e.start(); rs.push(await e.decide(s)); }
    expect(rs.slice(0, 10).every(r => r.status === 200)).toBe(true);
    expect(rs[10].status).toBe(429);
    expect(Number(rs[10].headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(rs[10].headers.get('retry-after'))).toBeLessThanOrEqual(60);
  });

  it('task 222 (linus #16731): the 11th /start a minute from one IP → 429, and it writes no pending record', async () => {
    const e = await setup();
    const rs = [];
    for (let i = 0; i < 11; i++) rs.push((await e.start()).r);
    expect(rs.slice(0, 10).every(r => r.status === 200)).toBe(true);
    expect(rs[10].status).toBe(429);
    expect(Object.keys(e.tree.connector.pending)).toHaveLength(10);
  });

  it('AS-T14e (task 222 probe): cf-connecting-ip decides the IP bucket; a forged XFF adds none; two cf IPs → two buckets', async () => {
    const e = await setup();
    await e.postJson('start', {}, { 'cf-connecting-ip': '51.1.2.3', 'x-forwarded-for': '1.2.3.4, 3.2.48.215' });
    await e.postJson('start', {}, { 'cf-connecting-ip': '51.1.2.3', 'x-forwarded-for': '5.6.7.8, 99.82.169.174' });
    await e.postJson('start', {}, { 'cf-connecting-ip': '51.9.9.9' });
    const ipBuckets = Object.keys(e.counts).filter(k => k.startsWith('ip_')).sort();
    expect(ipBuckets).toEqual(['ip_51.1.2.3', 'ip_51.9.9.9']);
    expect(e.counts['ip_51.1.2.3']).toBe(2);
  });

  it('A2 (task 222): a flood of unsigned calls to every route writes nothing to the database and is capped in memory', async () => {
    require('../../../connector-auth/_connector/db').__resetAnonForTests();
    const db = new MemDb({});
    const real = H.createAuthHandler({ verifyIdToken: async () => { throw new Error('x'); }, fetchCimd: async () => ({}), svc: db, log: () => {} });
    const statuses: number[] = [];
    for (let i = 0; i < 150; i++) {
      for (const [route, body, type] of [['token', 'grant_type=authorization_code&code=x', 'application/x-www-form-urlencoded'],
        ['revoke', 'token=x', 'application/x-www-form-urlencoded'], ['start', '{}', 'application/json'], ['decision', '{}', 'application/json']] as const) {
        const r = await real(new Request(`${AUTH}/${route}`, { method: 'POST', headers: { 'Content-Type': type, Origin: ORIGIN, 'x-forwarded-for': '203.0.113.9' }, body }));
        statuses.push(r.status);
      }
    }
    expect(db.writes()).toEqual([]);                        // no rate records, no pending, nothing
    expect(statuses.filter(s => s === 429).length).toBeGreaterThan(400); // 120 a minute per IP, 10 decisions
    expect(statuses.slice(0, 4).includes(429)).toBe(false);
  });

  it('only POST (and OPTIONS on consent routes); bodies over 16 KB → 413 before parsing', async () => {
    const e = await setup();
    const h = H.createAuthHandler({ verifyIdToken: async () => { throw new Error('x'); }, fetchCimd: async () => ({}), svc: e.db,
      anon: () => true, log: () => {} });
    expect((await h(new Request(`${AUTH}/token`, { method: 'GET' }))).status).toBe(405);
    expect((await h(new Request(`${AUTH}/token`, { method: 'OPTIONS' }))).status).toBe(405);
    const big = await e.postForm('token', { grant_type: 'authorization_code', code: 'x'.repeat(17 * 1024) });
    expect(big.status).toBe(413);
  });

  it('/token: JSON body, repeated parameters and unknown grant types are refused', async () => {
    const e = await setup();
    const a = await e.authorize();
    const json = await e.postJson('token', { grant_type: 'authorization_code', code: a.code }, { Origin: '' });
    expect(json.json.error).toBe('invalid_request');
    const twice = await e.send2(`grant_type=authorization_code&code=${a.code}&code=${a.code}`);
    expect(twice.json.error).toBe('invalid_request');
    expect((await e.postForm('token', { grant_type: 'client_credentials' })).json.error).toBe('unsupported_grant_type');
    expect((await e.tokenFor(a)).status).toBe(200); // none of those spent the code
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('sweeping', () => {
  it('a /start sweep deletes expired pending requests and old code tombstones only', async () => {
    const e = await setup();
    await e.start();
    const a = await e.authorize();
    e.tick(600_001);
    const fresh = await e.start();
    const h = H.createAuthHandler({ verifyIdToken: async () => { throw new Error('x'); }, fetchCimd: async () => ({}), svc: e.db, now: e.now,
      anon: () => true, log: () => {}, sweepChance: 1 });
    await h(new Request(`${AUTH}/start`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fresh.body, nonce_hash: await sha(rnd()) }) }));
    expect(Object.keys(e.tree.connector.pending)).toHaveLength(2); // the fresh one + the one just made
    expect(e.tree.connector.codes[await sha(a.code)]).toBeDefined();  // 60 s + 10 min tombstone not over yet
    e.tick(60_000);
    await h(new Request(`${AUTH}/start`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(fresh.body) }));
    expect(e.tree.connector.codes ?? {}).toEqual({});
  });

  it('A2 (task 222): a sweep never GETs the whole pending/codes tree; it asks for expired records only, 200 at most', async () => {
    const t = 1_800_000_000_000;
    const pending: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) pending[`old${String(i).padStart(3, '0')}`] = { exp: t - 1000 - i };
    for (let i = 0; i < 50; i++) pending[`new${i}`] = { exp: t + 600_000 };
    pending.noexp = { client_id: 'x' };
    const tree: Tree = { connector: { pending, codes: { c1: { exp: t - H.CODE_TOMBSTONE_MS - 1 }, c2: { exp: t } } } };
    const gets: Array<{ path: string; query?: Record<string, string> }> = [];
    /** Answers orderBy/endAt/limitToFirst like RTDB (nulls first); records every GET. */
    class QueryDb extends MemDb {
      async get<V>(path: string, query?: Record<string, string>): Promise<V | null> {
        gets.push({ path, query });
        const v = await super.get<Record<string, any>>(path);
        if (!v || !query?.orderBy) return v as V | null;
        const field = JSON.parse(query.orderBy);
        const key = (x: any) => (x && typeof x[field] === 'number' ? x[field] : -Infinity);
        let rows = Object.entries(v).sort(([, a], [, b]) => key(a) - key(b));
        if (query.endAt !== undefined) rows = rows.filter(([, x]) => key(x) <= Number(query.endAt));
        if (query.limitToFirst !== undefined) rows = rows.slice(0, Number(query.limitToFirst));
        return Object.fromEntries(rows) as V;
      }
    }
    await setup({ tree }); // fills the client cache into the same tree
    const db = new QueryDb(tree);
    const h = H.createAuthHandler({ verifyIdToken: async () => { throw new Error('x'); }, fetchCimd: async () => ({}), svc: db,
      now: () => t, anon: () => true, log: () => {}, sweepChance: 1 });
    const body = {
      response_type: 'code', client_id: CC, redirect_uri: LOOP, code_challenge: await sha(rnd()), code_challenge_method: 'S256',
      scope: 'lists:read', resource: MCP, nonce_hash: await sha(rnd()),
    };
    const r = await h(new Request(`${AUTH}/start`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    expect(r.status).toBe(200);
    const sweeps = gets.filter(g => g.path === 'connector/pending' || g.path === 'connector/codes');
    expect(sweeps.length).toBe(2);
    for (const g of sweeps) expect(g.query).toMatchObject({ orderBy: '"exp"', limitToFirst: String(H.SWEEP_BATCH) });
    expect(sweeps[0].query!.endAt).toBe(String(t));
    expect(sweeps[1].query!.endAt).toBe(String(t - H.CODE_TOMBSTONE_MS));
    const left = Object.keys(tree.connector.pending);
    expect(left.filter(k => k.startsWith('old')).length).toBe(500 - 199); // noexp + the 199 oldest gone in one batch of 200
    expect(left.filter(k => k.startsWith('new')).length).toBe(50);
    expect(left).not.toContain('noexp');
    expect(Object.keys(tree.connector.codes)).toEqual(['c2']);
  });
});
