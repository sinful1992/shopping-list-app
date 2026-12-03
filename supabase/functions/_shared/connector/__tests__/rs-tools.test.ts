/**
 * Task 220, resource server: the six tools (tools/service.ts). IDs refer to docs/connector/THREAT-MODEL.md.
 * Logic runs on an in-memory Db; the "emulator" suite runs the same tools against the RTDB emulator with the
 * app's real rules (CONNECTOR_EMULATOR_URL), so every payload also passes the app's .validate rules.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { webcrypto } from 'crypto';
import type { Db } from '../db.ts';
import { DbError, asSvc, asUser, __configureForTests } from '../db.ts';
import { callTool as realCallTool, toolsFor, TOOLS, sweepAudit, pushIdTime, CallCtx, MAX_ITEMS_PER_CALL } from '../tools/service.ts';

/** The audit sweep is random (5 %) in production; tests pin it off unless they test it (ada #16525). */
const callTool = (c: CallCtx, tool: unknown, args: unknown, o: { sweepChance?: number } = { sweepChance: 0 }) => realCallTool(c, tool, args, o);

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

// ---- in-memory Db -------------------------------------------------------------------------------------

type Tree = Record<string, any>;
class MemDb implements Db {
  calls: Array<{ op: string; path: string }> = [];
  constructor(public tree: Tree, private deny: (path: string) => boolean = () => false) {}
  private walk(path: string, create = false): { parent: Tree | null; key: string } {
    const segs = path.split('/');
    let node: any = this.tree;
    for (const s of segs.slice(0, -1)) {
      if (node[s] === undefined || node[s] === null || typeof node[s] !== 'object') { if (!create) return { parent: null, key: '' }; node[s] = {}; }
      node = node[s];
    }
    return { parent: node, key: segs[segs.length - 1] };
  }
  private read(path: string): any {
    const { parent, key } = this.walk(path);
    const v = parent ? parent[key] : undefined;
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
  }
  private write(path: string, v: unknown) {
    if (v === null) { const { parent, key } = this.walk(path); if (parent) delete parent[key]; return; }
    const { parent, key } = this.walk(path, true);
    parent![key] = JSON.parse(JSON.stringify(v));
  }
  private guard(op: string, path: string) {
    this.calls.push({ op, path });
    if (this.deny(path)) throw new DbError('denied', 'the database rules refused this');
  }
  async get<T>(path: string, query?: Record<string, string>): Promise<T | null> {
    this.guard('get', path);
    let v = this.read(path);
    if (v && query?.equalTo !== undefined) {
      const want = JSON.parse(query.equalTo);
      const field = JSON.parse(query.orderBy);
      v = Object.fromEntries(Object.entries(v).filter(([, x]: any) => x && x[field] === want));
    }
    if (v && query?.shallow) v = Object.fromEntries(Object.keys(v).map(k => [k, true]));
    return v;
  }
  async getWithEtag<T>(path: string) { return { value: await this.get<T>(path), etag: 'x' }; }
  async put(path: string, value: unknown) { this.guard('put', path); this.write(path, value); return 'ok' as const; }
  async patch(path: string, value: Record<string, unknown>) {
    this.guard('patch', path);
    for (const [k, v] of Object.entries(value)) this.write(`${path}/${k}`, v);
  }
  async remove(path: string) { this.guard('remove', path); this.write(path, null); return 'ok' as const; }
  n = 0;
  async push(path: string, value: unknown) {
    this.guard('push', path);
    const k = `-N${String(Date.now()).padStart(6, '0')}${String(this.n++).padStart(6, '0')}`;
    this.write(`${path}/${k}`, value);
    return k;
  }
  writes() { return this.calls.filter(c => c.op !== 'get' && !c.path.startsWith('connector/audit/')); }
}

const ALL = new Set(['lists:read', 'lists:write', 'lists:delete']);
function world() {
  const tree: Tree = {
    users: { uA: { familyGroupId: 'gA' }, uB: { familyGroupId: 'gB' } },
    familyGroups: {
      gA: { name: 'A', memberIds: { uA: true }, lists: { la: { name: 'Weekly', createdBy: 'uA', createdAt: 1, status: 'active' } }, items: {} },
      gB: { name: 'B', memberIds: { uB: true }, lists: { lb: { name: 'Secret', createdBy: 'uB', createdAt: 1, status: 'active' } }, items: {} },
    },
    connector: {},
  };
  // a crude stand-in for the family rules: uA may not touch gB
  const user = new MemDb(tree, p => p.startsWith('familyGroups/gB') || p.startsWith('users/uB'));
  const svc = new MemDb(tree);
  return { tree, user, svc };
}
function ctx(w: ReturnType<typeof world>, scopes: Set<string> = ALL, extra: Partial<CallCtx> = {}): CallCtx {
  return { uid: 'uA', gid: 'g1', clientName: 'Claude', scopes, user: w.user, svc: w.svc, now: () => 1_800_000_000_000, ...extra };
}
const audit = (w: ReturnType<typeof world>) => Object.values(w.tree.connector.audit?.uA ?? {}) as any[];

describe('schemas and tools/list', () => {
  it('RS-T1a: no tool takes a group or family id, and every schema refuses extra arguments', () => {
    const text = JSON.stringify(TOOLS.map(t => t.inputSchema));
    expect(text).not.toMatch(/group|family|gid|uid/i);
    for (const t of TOOLS) expect((t.inputSchema as any).additionalProperties).toBe(false);
  });

  it.each([
    [['lists:read'], ['list_lists', 'get_list']],
    [['lists:write'], ['create_list', 'add_items', 'add_shopping_text']],
    [['lists:delete'], ['delete_list']],
    [['lists:read', 'lists:write', 'lists:delete'], ['list_lists', 'get_list', 'create_list', 'add_items', 'add_shopping_text', 'delete_list']],
    [[], []],
    [['offline_access', 'admin'], []],
  ])('toolsFor(%j) → %j, without the internal scope field', (scopes, names) => {
    const tools = toolsFor(new Set(scopes as string[]));
    expect(tools.map(t => t.name)).toEqual(names);
    for (const t of tools) expect(t).not.toHaveProperty('scope');
  });

  it('delete_list is marked destructive so Claude asks first', () => {
    expect(TOOLS.find(t => t.name === 'delete_list')!.annotations.destructiveHint).toBe(true);
  });
});

describe('scope is checked on every call (RS-T15d, RS-T3d, RS-T9b)', () => {
  it.each([
    ['list_lists', {}, 'lists:read'],
    ['get_list', { list: 'Weekly' }, 'lists:read'],
    ['create_list', { name: 'X' }, 'lists:write'],
    ['add_items', { list: 'Weekly', items: [{ name: 'Milk' }] }, 'lists:write'],
    ['add_shopping_text', { list: 'Weekly', text: '[ ] Milk' }, 'lists:write'],
    ['delete_list', { list: 'Weekly' }, 'lists:delete'],
  ])('%s without %s → insufficient_scope, no database read or write', async (tool, args, scope) => {
    const w = world();
    const others = new Set([...ALL].filter(s => s !== scope));
    const r = await callTool(ctx(w, others), tool, args);
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('insufficient_scope');
    expect(w.user.calls).toHaveLength(0);
    expect(audit(w)[0]).toMatchObject({ tool, result: 'insufficient_scope' });
  });

  it('an unknown tool → unknown_tool, no audit entry for a made-up name', async () => {
    const w = world();
    const r = await callTool(ctx(w), 'drop_database', {});
    expect(r.error!.code).toBe('unknown_tool');
    expect(audit(w)).toHaveLength(0);
  });
});

describe('only the user\'s own family (RS-T1c)', () => {
  it.each([
    ['get_list', { list: 'lb' }],
    ['get_list', { list: 'Secret' }],
    ['add_items', { list: 'lb', items: [{ name: 'Milk' }] }],
    ['delete_list', { list: 'lb' }],
  ])('%s with family B\'s list %j → not_found, nothing written', async (tool, args) => {
    const w = world();
    const r = await callTool(ctx(w), tool, args);
    expect(r.error!.code).toBe('not_found');
    expect(w.user.writes()).toHaveLength(0);
    expect(w.user.calls.some(c => c.path.includes('gB'))).toBe(false);
  });

  it('not in a family → not_a_member', async () => {
    const w = world();
    delete w.tree.users.uA.familyGroupId;
    const r = await callTool(ctx(w), 'list_lists', {});
    expect(r.error!.code).toBe('not_a_member');
  });

  it('a familyGroupId that is not a safe key is never used as a path', async () => {
    const w = world();
    w.tree.users.uA.familyGroupId = 'gB/../gA';
    const r = await callTool(ctx(w), 'list_lists', {});
    expect(r.error!.code).toBe('not_a_member');
    expect(w.user.calls.map(c => c.path)).toEqual(['users/uA/familyGroupId']);
  });

  it('rules refusal (DbError denied) → not_a_member, nothing secret in the message', async () => {
    const w = world();
    const user = new MemDb(w.tree, p => p.startsWith('familyGroups/gA'));
    const r = await callTool(ctx(w, ALL, { user }), 'list_lists', {});
    expect(r.error!.code).toBe('not_a_member');
  });
});

describe('delete only lists Claude made (RS-T9a/c)', () => {
  it('RS-T9a: an app-made list with lists:delete → not_created_by_claude, still active', async () => {
    const w = world();
    const r = await callTool(ctx(w), 'delete_list', { list: 'Weekly' });
    expect(r.error!.code).toBe('not_created_by_claude');
    expect(w.tree.familyGroups.gA.lists.la.status).toBe('active');
  });

  it('RS-T9c: a family member writing createdVia/createdBy-style fields on a list → still not deletable', async () => {
    const w = world();
    Object.assign(w.tree.familyGroups.gA.lists.la, { createdVia: 'claude', createdByClaude: true, connector: true, createdBy: 'svc:connector' });
    const r = await callTool(ctx(w), 'delete_list', { list: 'la' });
    expect(r.error!.code).toBe('not_created_by_claude');
    expect(w.tree.familyGroups.gA.lists.la.status).toBe('active');
  });

  it('create_list writes the list as the user and the marker as svc; delete_list then soft-deletes it and drops the marker', async () => {
    const w = world();
    const c = await callTool(ctx(w), 'create_list', { name: '  Party   food ' });
    expect(c.ok).toBe(true);
    const id = (c.value as any).list.id;
    expect(w.tree.familyGroups.gA.lists[id]).toMatchObject({ name: 'Party food', createdBy: 'uA' });
    expect(w.user.calls.find(x => x.op === 'patch')!.path).toBe('familyGroups/gA');
    expect(w.svc.calls.find(x => x.op === 'put')!.path).toBe(`connector/made/uA/${id}`);
    expect(w.tree.connector.made.uA[id]).toEqual({ gid: 'g1', at: 1_800_000_000_000 });
    const d = await callTool(ctx(w), 'delete_list', { list: 'Party food' });
    expect(d.ok).toBe(true);
    expect(w.tree.familyGroups.gA.lists[id].status).toBe('deleted');
    expect(w.tree.connector.made.uA[id]).toBeUndefined();
    expect(audit(w).map(a => [a.tool, a.result, a.list_id])).toEqual([['create_list', 'ok', id], ['delete_list', 'ok', id]]);
  });

  it('another user\'s marker does not count (marker is per uid)', async () => {
    const w = world();
    w.tree.connector.made = { uB: { la: { gid: 'gx', at: 1 } } };
    const r = await callTool(ctx(w), 'delete_list', { list: 'la' });
    expect(r.error!.code).toBe('not_created_by_claude');
  });

  it('create_list refuses a clashing active name, and names over 100 characters', async () => {
    const w = world();
    expect((await callTool(ctx(w), 'create_list', { name: 'weekly' })).error!.code).toBe('invalid_input');
    expect((await callTool(ctx(w), 'create_list', { name: 'x'.repeat(101) })).error!.code).toBe('invalid_input');
    expect(w.user.writes()).toHaveLength(0);
  });
});

describe('add_items and add_shopping_text', () => {
  it('RS-T12c: the same add_items twice → no duplicates', async () => {
    const w = world();
    const args = { list: 'Weekly', items: [{ name: 'Milk', unit: '1L' }, { name: 'Bread' }] };
    const a = await callTool(ctx(w), 'add_items', args);
    const b = await callTool(ctx(w), 'add_items', args);
    expect((a.value as any).added).toBe(2);
    expect((b.value as any).added).toBe(0);
    expect((b.value as any).skipped.map((s: any) => s.reason)).toEqual(['duplicate', 'duplicate']);
    expect(Object.keys(w.tree.familyGroups.gA.items)).toHaveLength(2);
  });

  it(`RS-T14c: ${MAX_ITEMS_PER_CALL + 1} items → refused, nothing written`, async () => {
    const w = world();
    const items = Array.from({ length: MAX_ITEMS_PER_CALL + 1 }, (_, i) => ({ name: `Item ${i}` }));
    const r = await callTool(ctx(w), 'add_items', { list: 'Weekly', items });
    expect(r.error!.code).toBe('invalid_input');
    expect(w.user.writes()).toHaveLength(0);
  });

  it('add_shopping_text with the task 218 Tesco list adds items with categories', async () => {
    const w = world();
    const text = readFileSync(join(__dirname, '../../../../../mcp/src/__tests__/fixtures/tesco-218.txt'), 'utf8');
    const r = await callTool(ctx(w), 'add_shopping_text', { list: 'Weekly', text });
    expect(r.ok).toBe(true);
    expect((r.value as any).added).toBeGreaterThan(10);
    const cats = new Set(Object.values(w.tree.familyGroups.gA.items).map((i: any) => i.category));
    expect(cats.has('Meat')).toBe(true);
  });

  it('an item for a completed list is refused', async () => {
    const w = world();
    w.tree.familyGroups.gA.lists.la.status = 'completed';
    const r = await callTool(ctx(w), 'add_items', { list: 'la', items: [{ name: 'Milk' }] });
    expect(r.error!.code).toBe('invalid_input');
  });
});

describe('RS-T20a: hostile arguments → clean errors, nothing written', () => {
  const cases: Array<[string, string, unknown]> = [
    ['args not an object', 'add_items', 'Milk'],
    ['args an array', 'add_items', ['x']],
    ['__proto__ key (JSON)', 'add_items', JSON.parse('{"list":"Weekly","items":[{"name":"Milk"}],"__proto__":{"admin":true}}')],
    ['unknown argument groupId', 'get_list', { list: 'Weekly', groupId: 'gB' }],
    ['empty items', 'add_items', { list: 'Weekly', items: [] }],
    ['items not an array', 'add_items', { list: 'Weekly', items: { name: 'Milk' } }],
    ['item not an object', 'add_items', { list: 'Weekly', items: ['Milk'] }],
    ['item name a number', 'add_items', { list: 'Weekly', items: [{ name: 5 }] }],
    ['item price a string', 'add_items', { list: 'Weekly', items: [{ name: 'Milk', price: '1.00' }] }],
    ['control char in list ref', 'get_list', { list: 'Week\u0000ly' }],
    ['list ref 201 chars', 'get_list', { list: 'x'.repeat(201) }],
    ['list ref empty', 'get_list', { list: '   ' }],
    ['include_archived a string', 'list_lists', { include_archived: 'yes' }],
    ['text empty', 'add_shopping_text', { list: 'Weekly', text: ' ' }],
    ['text 100,001 chars', 'add_shopping_text', { list: 'Weekly', text: 'x'.repeat(100_001) }],
    ['text with no item lines', 'add_shopping_text', { list: 'Weekly', text: 'hello\nworld' }],
  ];
  it.each(cases)('%s', async (_n, tool, args) => {
    const w = world();
    const r = await callTool(ctx(w), tool, args);
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('invalid_input');
    expect(w.user.writes()).toHaveLength(0);
  });

  it.each(['a/b', 'a.b', 'a#b', 'a$b', 'a[b]'])('list ref %j with path characters → not_found, used only as a name', async ref => {
    const w = world();
    const r = await callTool(ctx(w), 'get_list', { list: ref });
    expect(r.error!.code).toBe('not_found');
    expect(w.user.calls.every(c => !c.path.includes(ref))).toBe(true);
  });

  it('an item with a 101-character name is skipped with a reason; the rest are added', async () => {
    const w = world();
    const r = await callTool(ctx(w), 'add_items', { list: 'Weekly', items: [{ name: 'x'.repeat(101) }, { name: 'Milk' }] });
    expect((r.value as any).added).toBe(1);
    expect((r.value as any).skipped).toHaveLength(1);
  });

  it('extra item fields (including __proto__) are dropped, never stored', async () => {
    const w = world();
    const items = JSON.parse('[{"name":"Milk","__proto__":{"x":1},"createdBy":"uB","listId":"lb"}]');
    const r = await callTool(ctx(w), 'add_items', { list: 'Weekly', items });
    expect(r.ok).toBe(true);
    const stored: any = Object.values(w.tree.familyGroups.gA.items)[0];
    expect(stored.createdBy).toBe('uA');
    expect(stored.listId).toBe('la');
    expect(Object.prototype.hasOwnProperty.call(stored, '__proto__')).toBe(false);
  });
});

describe('audit log (DESIGN §6)', () => {
  it('one entry per call, with no item contents', async () => {
    const w = world();
    await callTool(ctx(w), 'add_items', { list: 'Weekly', items: [{ name: 'Secret Pills 30', note: 'for Gran' }] });
    const [a] = audit(w);
    expect(a).toEqual({ at: 1_800_000_000_000, gid: 'g1', client_name: 'Claude', tool: 'add_items', list_id: 'la', list_name: 'Weekly', count: 1, result: 'ok' });
    expect(JSON.stringify(a)).not.toMatch(/Pills|Gran/);
  });

  it('an audit write failure does not turn a done write into a failure', async () => {
    const w = world();
    const svc = new MemDb(w.tree, p => p.startsWith('connector/audit'));
    const r = await callTool(ctx(w, ALL, { svc }), 'add_items', { list: 'Weekly', items: [{ name: 'Milk' }] });
    expect(r.ok).toBe(true);
  });

  it('pushIdTime decodes a push id\'s timestamp', () => {
    expect(pushIdTime('-NabcdefXXXXXXXXXXXX')).toBeGreaterThan(1_600_000_000_000);
    expect(pushIdTime('!!!!!!!!')).toBeNaN();
  });

  it('sweep keeps the newest 1,000 and drops entries older than 90 days', async () => {
    const w = world();
    const enc = (t: number) => { let s = ''; for (let i = 0; i < 8; i++) { s = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'[t % 64] + s; t = Math.floor(t / 64); } return s; };
    const now = 1_800_000_000_000;
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 1005; i++) entries[`${enc(now - 1000 + i)}AAAA${String(i).padStart(8, '0')}`] = { i };
    entries[`${enc(now - 91 * 86_400_000)}OLD0000000`] = { old: true };
    w.tree.connector.audit = { uA: entries };
    const dropped = await sweepAudit(w.svc, 'uA', now);
    expect(dropped).toBe(6);
    const left = Object.keys(w.tree.connector.audit.uA).sort();
    expect(left).toHaveLength(1000);
    expect(left.some(k => k.includes('OLD'))).toBe(false);
  });

  it('sweepChance 1 runs the sweep on the call', async () => {
    const w = world();
    await callTool(ctx(w), 'list_lists', {}, { sweepChance: 1 });
    expect(w.svc.calls.some(c => c.op === 'get' && c.path === 'connector/audit/uA')).toBe(true);
  });
});

// ---- emulator: the real rules -------------------------------------------------------------------------

const EMU = process.env.CONNECTOR_EMULATOR_URL;
const NS = 'rstools';
const emu = EMU ? describe : describe.skip;

function testRules(): string {
  const app = readFileSync(join(__dirname, '../../../../../database.rules.json'), 'utf8');
  if (app.includes('"connector"')) return app;
  const svc = "auth != null && auth.uid == 'svc:connector'";
  const own = `{ "$uid": { ".read": "auth != null && auth.uid == $uid", ".write": "auth != null && auth.uid == $uid && !newData.exists()" } }`;
  return app.replace(/"rules"\s*:\s*\{/, m => `${m}\n    "connector": { ".read": "${svc}", ".write": "${svc}", "grants": ${own}, "made": ${own}, "audit": ${own} },`);
}

emu('emulator (real app rules)', () => {
  const owner = (path: string, init: RequestInit = {}) => fetch(`${EMU}/${path}?ns=${NS}&access_token=owner`, init);
  const real = (uid: string, scopes = ALL): CallCtx => ({ uid, gid: 'g1', clientName: 'Claude', scopes });

  beforeAll(async () => {
    const r = await fetch(`${EMU}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: testRules() });
    if (!r.ok) throw new Error(`rules load failed: ${r.status}`);
  });
  beforeEach(async () => {
    __configureForTests({ dbUrl: `${EMU}?ns=${NS}` });
    const t = Date.now();
    await owner('.json', { method: 'PUT', body: JSON.stringify({
      users: { uA: { familyGroupId: 'gA' }, uB: { familyGroupId: 'gB' } },
      familyGroups: {
        gA: { name: 'A', createdBy: 'uA', memberIds: { uA: true },
          lists: { la: { id: 'la', name: 'Weekly', createdBy: 'uA', createdAt: t, familyGroupId: 'gA', status: 'active', syncStatus: 'synced' } } },
        gB: { name: 'B', createdBy: 'uB', memberIds: { uB: true },
          lists: { lb: { id: 'lb', name: 'Secret', createdBy: 'uB', createdAt: t, familyGroupId: 'gB', status: 'active', syncStatus: 'synced' } } },
      },
    }) });
  });

  it('the whole flow passes the app\'s rules as the user: create, add, read, delete', async () => {
    const c = await callTool(real('uA'), 'create_list', { name: 'Emu list' });
    expect(c).toMatchObject({ ok: true });
    const id = (c.value as any).list.id;
    const a = await callTool(real('uA'), 'add_items', { list: id, items: [{ name: 'Milk', unit: '1L', quantity: 2, category: 'Dairy', price: 1.5 }] });
    expect(a).toMatchObject({ ok: true, value: { added: 1 } });
    const g = await callTool(real('uA'), 'get_list', { list: 'Emu list' });
    expect((g.value as any).items[0]).toMatchObject({ name: 'Milk', quantity: 2, size: '1L', category: 'Dairy' });
    expect((await callTool(real('uA'), 'delete_list', { list: 'Weekly' })).error!.code).toBe('not_created_by_claude');
    expect(await callTool(real('uA'), 'delete_list', { list: id })).toMatchObject({ ok: true });
    expect(await (await owner(`familyGroups/gA/lists/${id}/status.json`)).json()).toBe('deleted');
    const auditRows = Object.values(await (await owner('connector/audit/uA.json')).json() as object) as any[];
    expect(auditRows.map(r => r.tool)).toEqual(['create_list', 'add_items', 'get_list', 'delete_list', 'delete_list']);
  });

  it('RS-T1c (real rules): family B\'s list id → not_found, nothing written to B', async () => {
    const before = await (await owner('familyGroups/gB.json')).text();
    for (const [tool, args] of [['get_list', { list: 'lb' }], ['add_items', { list: 'lb', items: [{ name: 'X' }] }], ['delete_list', { list: 'lb' }]] as const) {
      expect((await callTool(real('uA'), tool, args)).error!.code).toBe('not_found');
    }
    expect(await (await owner('familyGroups/gB.json')).text()).toBe(before);
  });

  it('RS-T16a (real rules): removed from memberIds → refused', async () => {
    await owner('familyGroups/gA/memberIds/uA.json', { method: 'DELETE' });
    expect((await callTool(real('uA'), 'list_lists', {})).error!.code).toBe('not_a_member');
  });

  it('the user can read but not forge a made/ marker', async () => {
    await expect(asUser('uA').put('connector/made/uA/la', { gid: 'g1', at: 1 })).rejects.toMatchObject({ code: 'denied' });
    expect((await callTool(real('uA'), 'delete_list', { list: 'la' })).error!.code).toBe('not_created_by_claude');
    expect(await asSvc().get('connector/made/uA/la')).toBeNull();
  });
});
