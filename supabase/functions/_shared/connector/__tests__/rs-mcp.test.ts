/**
 * Task 220, resource server: the MCP endpoint (tools/mcp.ts). IDs refer to docs/connector/THREAT-MODEL.md.
 * The token verifier is a stand-in here (ada's as-tokens tests cover signatures, alg, kid, iss, aud, exp);
 * these tests cover what the RS decides after it: grant, effective scope, limits, headers, JSON-RPC.
 */
import { webcrypto } from 'crypto';
import { createHandler, McpDeps, MAX_BODY, LIMITS, LAST_USED_EVERY_MS } from '../tools/mcp.ts';
import { MemDb, Tree } from './rs-memdb.test';
import { __resetAnonForTests } from '../db.ts';

beforeEach(() => __resetAnonForTests());

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

const PRM = 'https://p.web.app/.well-known/oauth-protected-resource';
const NOW = 1_800_000_000_000;
const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1QSJ9.c2ln';

function setup(o: { scope?: string; grantScopes?: Record<string, boolean>; claims?: any; verifyError?: any; limits?: Record<string, number> } = {}) {
  const tree: Tree = {
    users: { uA: { familyGroupId: 'gA' } },
    familyGroups: { gA: { name: 'A', memberIds: { uA: true }, lists: { la: { name: 'Weekly', createdBy: 'uA', createdAt: 1, status: 'active' } }, items: {} } },
    connector: { grants: {
      uA: { g1: { client_id: 'https://claude.ai/cimd', client_name: 'Claude', scopes: o.grantScopes ?? { 'lists:read': true, 'lists:write': true }, created_at: 1 } },
      uB: { gB1: { client_id: 'https://claude.ai/cimd', client_name: 'Claude', scopes: { 'lists:read': true }, created_at: 1 } },
    } },
  };
  const svc = new MemDb(tree);
  const user = new MemDb(tree, p => !p.startsWith('users/uA') && !p.startsWith('familyGroups/gA'));
  const logs: any[] = [];
  const counts: Record<string, number> = {};
  const verifyCalls: string[] = [];
  const deps: McpDeps = {
    verify: async (jwt: string) => {
      verifyCalls.push(jwt);
      if (o.verifyError) throw o.verifyError;
      if (jwt !== TOKEN) throw Object.assign(new Error('bad'), { code: 'invalid_token' });
      return { sub: 'uA', gid: 'g1', client_id: 'https://claude.ai/cimd', scope: o.scope ?? 'lists:read lists:write', ...o.claims };
    },
    resourceMetadataUrl: PRM,
    now: () => NOW,
    svc,
    user: () => user,
    rate: async (bucket: string, limit: number) => {
      counts[bucket] = (counts[bucket] ?? 0) + 1;
      const l = o.limits?.[bucket.replace(/_[0-9a-f]{8}_/, '_X_')] ?? limit;
      return { ok: counts[bucket] <= l, retryAfterS: 17 };
    },
    log: l => logs.push(l),
    sweepChance: 0,
  };
  return { tree, svc, user, logs, counts, verifyCalls, handle: createHandler(deps) };
}

let nextId = 1;
const post = (body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
  new Request('https://x.supabase.co/functions/v1/connector-mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '9.9.9.9', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) });
const call = (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args });

describe('RS-T13b: every response carries Cache-Control: private, no-store', () => {
  it.each([
    ['200 tools/list', () => post(rpc('tools/list')), {}],
    ['202 notification', () => post({ jsonrpc: '2.0', method: 'notifications/initialized' }), {}],
    ['401 no token', () => post(rpc('tools/list'), {}), {}],
    ['403 insufficient_scope', () => post(call('delete_list', { list: 'Weekly' })), {}],
    ['405 GET', () => new Request('https://x/', { method: 'GET' }), {}],
    ['413 big body', () => post('x'.repeat(MAX_BODY + 1)), {}],
    ['429 limited', () => post(call('list_lists')), { limits: { u_X_m: 0 } }],
    ['500 verifier misconfigured', () => post(rpc('tools/list')), { verifyError: Object.assign(new Error('no JWK'), { code: 'server_error' }) }],
  ] as const)('%s', async (_n, req, opts) => {
    const s = setup(opts as any);
    const res = await s.handle(req());
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('transport', () => {
  it.each(['GET', 'DELETE', 'PUT'])('%s → 405, Allow: POST', async method => {
    const res = await setup().handle(new Request('https://x/', { method }));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('RS-T14b: a 65 KB body → 413 before the token is even checked (content-length)', async () => {
    const s = setup();
    const res = await s.handle(post('x'.repeat(65 * 1024)));
    expect(res.status).toBe(413);
    expect(s.verifyCalls).toHaveLength(0);
  });

  it('RS-T14b: a streamed body with no content-length is cut at 64 KB too', async () => {
    const s = setup();
    const big = new TextEncoder().encode('x'.repeat(16 * 1024));
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(big); c.close(); } });
    const req = new Request('https://x/', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: stream, duplex: 'half' } as any);
    expect(req.headers.get('content-length')).toBeNull();
    const res = await s.handle(req);
    expect(res.status).toBe(413);
    expect(s.verifyCalls).toHaveLength(0);
  });

  it('exactly 64 KB is accepted (then fails as JSON)', async () => {
    const res = await setup().handle(post('x'.repeat(MAX_BODY)));
    expect(res.status).toBe(400);
  });

  it.each([
    ['not JSON', '{', -32700],
    ['a batch array', JSON.stringify([rpc('ping')]), -32600],
    ['no jsonrpc', JSON.stringify({ id: 1, method: 'ping' }), -32600],
    ['method not a string', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 5 }), -32600],
    ['id an object', JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'ping' }), -32600],
  ])('%s → 400 JSON-RPC error %i', async (_n, body, code) => {
    const res = await setup().handle(post(body));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(code);
  });

  it('unknown method → -32601', async () => {
    expect((await (await setup().handle(post(rpc('resources/list')))).json()).error.code).toBe(-32601);
  });

  it('initialize negotiates a known version, else the latest; no session id is issued', async () => {
    const s = setup();
    const a = await s.handle(post(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } })));
    expect((await a.json()).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shopping-list' } });
    expect(a.headers.get('Mcp-Session-Id')).toBeNull();
    const b = await s.handle(post(rpc('initialize', { protocolVersion: '1999-01-01' })));
    expect((await b.json()).result.protocolVersion).toBe('2025-11-25');
  });

  it('an unsupported MCP-Protocol-Version header → 400', async () => {
    const res = await setup().handle(post(rpc('tools/list'), { Authorization: `Bearer ${TOKEN}`, 'MCP-Protocol-Version': '2024-01-01' }));
    expect(res.status).toBe(400);
  });

  it('ping → {}', async () => {
    expect((await (await setup().handle(post(rpc('ping')))).json()).result).toEqual({});
  });
});

describe('token and grant (RS-T3*, RS-T15a)', () => {
  const chal = (res: Response) => res.headers.get('WWW-Authenticate') || '';

  it('no token → 401 with resource_metadata and scope, no error attribute', async () => {
    const res = await setup().handle(post(rpc('tools/list'), {}));
    expect(res.status).toBe(401);
    expect(chal(res)).toBe(`Bearer resource_metadata="${PRM}", scope="lists:read lists:write lists:delete offline_access"`);
  });

  it.each([['Basic abc'], ['Bearer'], ['Bearer '], ['Bearer a b'], [`Bearer ${TOKEN}"x`], ['bearer' + ' ' + TOKEN + ' extra']])(
    'malformed Authorization %j → 401 invalid_token, verifier not called', async h => {
      const s = setup();
      const res = await s.handle(post(rpc('tools/list'), { Authorization: h }));
      expect(res.status).toBe(401);
      expect(chal(res)).toContain('error="invalid_token"');
      expect(s.verifyCalls).toHaveLength(0);
    });

  it('RS-T3a/b: the verifier refuses (expired, wrong aud/iss, alg none, unknown kid…) → 401 invalid_token', async () => {
    const res = await setup().handle(post(rpc('tools/list'), { Authorization: 'Bearer eyJ.bad.sig' }));
    expect(res.status).toBe(401);
    expect(chal(res)).toContain('error="invalid_token"');
  });

  it('RS-T3c / RS-T15a: grant deleted (Disconnect) → the next call is 401', async () => {
    const s = setup();
    expect((await s.handle(post(rpc('tools/list')))).status).toBe(200);
    delete s.tree.connector.grants.uA.g1;
    const res = await s.handle(post(call('list_lists')));
    expect(res.status).toBe(401);
    expect(s.user.calls).toHaveLength(0);
  });

  it('RS-T3e: client_id differs from the grant\'s → 401', async () => {
    const res = await setup({ claims: { client_id: 'https://evil.example/cimd' } }).handle(post(rpc('tools/list')));
    expect(res.status).toBe(401);
  });

  it('RS-T3e: a gid that is another user\'s grant → 401 (grants are read under the token\'s own sub)', async () => {
    const res = await setup({ claims: { gid: 'gB1' } }).handle(post(rpc('tools/list')));
    expect(res.status).toBe(401);
  });

  it.each(['a/b', 'svc:connector', 'x'.repeat(129), 'a"b'])('RS-T2c: sub %j → 401 before any database read', async sub => {
    const s = setup({ claims: { sub } });
    const res = await s.handle(post(rpc('tools/list')));
    expect(res.status).toBe(401);
    expect(s.svc.calls).toHaveLength(0);
  });

  it.each(['a/b', '', 'a.b'])('gid %j → 401 before any database read', async gid => {
    const s = setup({ claims: { gid } });
    expect((await s.handle(post(rpc('tools/list')))).status).toBe(401);
    expect(s.svc.calls).toHaveLength(0);
  });
});

describe('effective scope = token ∩ grant (RS-T3d, RS-T15d)', () => {
  const names = async (s: ReturnType<typeof setup>) =>
    (await (await s.handle(post(rpc('tools/list')))).json()).result.tools.map((t: any) => t.name);

  it('token wider than the grant: only the grant\'s tools are listed and callable', async () => {
    const s = setup({ scope: 'lists:read lists:write lists:delete', grantScopes: { 'lists:read': true } });
    expect(await names(s)).toEqual(['list_lists', 'get_list']);
    const res = await s.handle(post(call('add_items', { list: 'Weekly', items: [{ name: 'Milk' }] })));
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(res.headers.get('WWW-Authenticate')).toContain('scope="lists:write"');
    expect((await res.json()).error.data.error).toBe('insufficient_scope');
    expect(Object.keys(s.tree.familyGroups.gA.items)).toHaveLength(0);
    // the tools still inside the intersection keep working
    expect((await s.handle(post(call('list_lists')))).status).toBe(200);
  });

  it('grant wider than the token: the token limits', async () => {
    const s = setup({ scope: 'lists:read', grantScopes: { 'lists:read': true, 'lists:write': true, 'lists:delete': true } });
    expect(await names(s)).toEqual(['list_lists', 'get_list']);
  });

  it('untick in the app (grant scope set false) narrows a live token at once', async () => {
    const s = setup();
    expect(await names(s)).toContain('add_items');
    s.tree.connector.grants.uA.g1.scopes['lists:write'] = false;
    expect(await names(s)).toEqual(['list_lists', 'get_list']);
  });

  it('done check: read + add granted → a direct delete_list is refused with insufficient_scope, the list survives', async () => {
    const s = setup();
    const res = await s.handle(post(call('delete_list', { list: 'Weekly' })));
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('scope="lists:delete"');
    expect(s.tree.familyGroups.gA.lists.la.status).toBe('active');
  });

  it('scope values in odd shapes (truthy non-true, extra names) do not count', async () => {
    const s = setup({ scope: 'lists:read  lists:write lists:delete admin', grantScopes: { 'lists:read': true, 'lists:write': 'true' as any, 'lists:delete': 1 as any } });
    expect(await names(s)).toEqual(['list_lists', 'get_list']);
  });
});

describe('tools/call', () => {
  it('list_lists returns text + structuredContent, and logs only a uid tag', async () => {
    const s = setup();
    const res = await s.handle(post(call('list_lists')));
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.lists[0].name).toBe('Weekly');
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(s.logs[0]).toEqual({ at: NOW, uid: expect.stringMatching(/^[0-9a-f]{8}$/), tool: 'list_lists', result: 'ok' });
    expect(JSON.stringify(s.logs)).not.toContain('uA');
  });

  it('a tool error is a result with isError, not a JSON-RPC error', async () => {
    const body = await (await setup().handle(post(call('get_list', { list: 'nope' })))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.error).toBe('not_found');
  });

  it('unknown tool → -32602', async () => {
    expect((await (await setup().handle(post(call('rm_rf')))).json()).error.code).toBe(-32602);
  });

  it('add_items as the user: the item lands in family A', async () => {
    const s = setup();
    const body = await (await s.handle(post(call('add_items', { list: 'Weekly', items: [{ name: 'Milk', unit: '1L' }] })))).json();
    expect(body.result.structuredContent.added).toBe(1);
    expect(Object.values(s.tree.familyGroups.gA.items)[0]).toMatchObject({ name: 'Milk', createdBy: 'uA', listId: 'la' });
  });
});

describe('limits (RS-T14a, DESIGN §7)', () => {
  it(`RS-T14a: call ${LIMITS.uidPerMin + 1} in a minute → 429 + Retry-After, nothing run`, async () => {
    const s = setup();
    for (let i = 0; i < LIMITS.uidPerMin; i++) expect((await s.handle(post(call('list_lists')))).status).toBe(200);
    const res = await s.handle(post(call('add_items', { list: 'Weekly', items: [{ name: 'Milk' }] })));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('17');
    expect(Object.keys(s.tree.familyGroups.gA.items)).toHaveLength(0);
  });

  it('the per-uid limits count tool calls only; tools/list does not use them up', async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) await s.handle(post(rpc('tools/list')));
    expect(Object.keys(s.counts).filter(k => k.startsWith('u_'))).toHaveLength(0);
  });

  it('the per-day limit applies too', async () => {
    const s = setup({ limits: { u_X_d: 2 } });
    await s.handle(post(call('list_lists')));
    await s.handle(post(call('list_lists')));
    expect((await s.handle(post(call('list_lists')))).status).toBe(429);
  });

  it(`task 222 A1: per-IP cap ${LIMITS.ipPerMin}/min in memory → 429 before the token is checked, no database work`, async () => {
    const s = setup();
    for (let i = 0; i < LIMITS.ipPerMin; i++) await s.handle(post(rpc('ping'), {}));
    const before = s.svc.calls.length;
    const res = await s.handle(post(rpc('ping')));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(s.verifyCalls).toHaveLength(0);
    expect(s.svc.calls.length).toBe(before);
    // another IP is not affected
    expect((await s.handle(post(rpc('ping'), { Authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': '8.8.8.8' }))).status).toBe(200);
  });

  it('task 222 A-ada-1: a flood of bad or missing tokens never writes or reads the database', async () => {
    const s = setup();
    for (let i = 0; i < 50; i++) {
      const r = await s.handle(post(rpc('tools/list'), { Authorization: i % 2 ? 'Bearer nope' : '', 'cf-connecting-ip': `10.0.0.${i}` }));
      expect(r.status).toBe(401);
    }
    expect(s.svc.calls).toHaveLength(0);
    expect(Object.keys(s.counts)).toHaveLength(0);
  });

  it(`task 222: whole-route cap ${LIMITS.routePerMin}/min per isolate holds against IP rotation`, async () => {
    const s = setup();
    for (let i = 0; i < LIMITS.routePerMin; i++) {
      await s.handle(post(rpc('ping'), { 'cf-connecting-ip': `10.${i >> 16 & 255}.${i >> 8 & 255}.${i & 255}` }));
    }
    expect((await s.handle(post(rpc('ping'), { 'cf-connecting-ip': '7.7.7.7' }))).status).toBe(429);
  });

  it(`task 222: one account is capped at ${LIMITS.uidAnyPerMin}/min for any method, before the grant read`, async () => {
    const s = setup();
    for (let i = 0; i < LIMITS.uidAnyPerMin; i++) {
      await s.handle(post(rpc('ping'), { Authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': `10.1.${i >> 8}.${i & 255}` }));
    }
    const reads = s.svc.calls.length;
    const res = await s.handle(post(rpc('tools/list'), { Authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': '7.7.7.8' }));
    expect(res.status).toBe(429);
    expect(s.svc.calls.length).toBe(reads);
  });
});

describe('last_used_at', () => {
  it(`written at most once per ${LAST_USED_EVERY_MS / 60000} min`, async () => {
    const s = setup();
    await s.handle(post(rpc('tools/list')));
    expect(s.tree.connector.grants.uA.g1.last_used_at).toBe(NOW);
    await s.handle(post(rpc('tools/list')));
    expect(s.svc.calls.filter(c => c.op === 'put')).toHaveLength(1);
  });

  it('a grant deleted between the read and the write is not re-created', async () => {
    const s = setup();
    const orig = s.svc.getWithEtag.bind(s.svc);
    s.svc.getWithEtag = async (p: string) => {
      const r = await orig(p);
      if (p.startsWith('connector/grants/')) delete s.tree.connector.grants.uA.g1; // Disconnect right after the read
      return r as any;
    };
    await s.handle(post(rpc('tools/list')));
    expect(s.tree.connector.grants.uA.g1).toBeUndefined();
  });
});

describe('RS-T13a: no secret in any response or log', () => {
  it('error paths leak neither the token nor database details', async () => {
    const out: string[] = [];
    const reqs: Array<[Partial<Parameters<typeof setup>[0]>, () => Request]> = [
      [{}, () => post(rpc('tools/list'), { Authorization: `Bearer ${TOKEN}x` })],
      [{ verifyError: Object.assign(new Error(`bad ${TOKEN}`), { code: 'server_error' }) }, () => post(rpc('tools/list'))],
      [{ verifyError: new Error(`kid unknown in ${TOKEN}`) }, () => post(rpc('tools/list'))],
      [{}, () => post('{bad json ' + TOKEN)],
    ];
    for (const [o, r] of reqs) {
      const s = setup(o);
      const res = await s.handle(r());
      out.push(await res.text(), JSON.stringify([...res.headers]), JSON.stringify(s.logs));
    }
    // and a database failure with the URL in its message
    const s = setup();
    s.svc.getWithEtag = async () => { throw new Error(`fetch https://db/x.json?access_token=ya29.SECRET failed`); };
    const res = await s.handle(post(rpc('tools/list')));
    expect(res.status).toBe(500);
    out.push(await res.text(), JSON.stringify(s.logs));
    const all = out.join('\n');
    expect(all).not.toMatch(/eyJ|access_token|ya29|SECRET/);
  });
});
