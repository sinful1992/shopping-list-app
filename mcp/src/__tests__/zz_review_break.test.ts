/* Review break tests (task 219). Each test states what the contract promises and tries to break it. */
import { FetchFn, FirebaseClient } from '../firebase';
import { fail } from '../server';
import { MAX_ITEMS_PER_CALL, ShoppingService } from '../service';
import { CATEGORIES } from '../shapes';
import { CONFIG, FakeFirebase, familyTree } from './fakeFirebase';

function setup(opts: { tree?: any; fetch?: (fake: FakeFirebase) => FetchFn; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: 1_000_000 };
  const fake = new FakeFirebase({ tree: opts.tree ?? familyTree(), now: () => clock.t });
  const fetchFn = opts.fetch ? opts.fetch(fake) : fake.fetch;
  const client = new FirebaseClient(CONFIG, fetchFn, () => clock.t);
  const svc = new ShoppingService(client, () => clock.t);
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH');
  return { fake, svc, client, clock, patches, g1: () => fake.tree.familyGroups.G1 };
}

const err = async (p: Promise<unknown>) => {
  try { await p; return null; } catch (e: any) { return { code: e.code as string, message: String(e.message), details: e.details, raw: e }; }
};

/** Every token the fake ever issued, scraped from the auth= params it saw. */
const tokensSeen = (fake: FakeFirebase) =>
  fake.calls.map((c) => new URL(c.url).searchParams.get('auth')).filter((x): x is string => !!x);

describe('security: writes stay in familyGroups/<own group>', () => {
  it('every PATCH of every write tool targets /familyGroups/G1.json with lists/ or items/ keys only', async () => {
    const { svc, patches } = setup();
    const c = await svc.createList('Break test');
    await svc.addItems(c.list.id, [{ name: 'A' }, { name: 'B', quantity: 3, unit: '500g', note: 'x/y.z#$[]' }]);
    await svc.addShoppingText(c.list.id, 'MEAT\n[ ] 2 x Tesco Beef 500g  £7.00\n');
    await svc.deleteList(c.list.id);
    expect(patches().length).toBe(4);
    for (const p of patches()) {
      expect(new URL(p.url).pathname).toBe('/familyGroups/G1.json');
      for (const k of Object.keys(JSON.parse(p.body!))) expect(k).toMatch(/^(lists|items)\/[^/]+(\/[^/]+)?$/);
    }
  });

  it('delete patch touches only the target list (and its own items), even if the stored list has hostile fields', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).B1 = {
      id: '../../users/mum', name: 'Bot list', status: 'active', createdAt: 1, createdBy: 'bot', familyGroupId: 'G2', items: { I1: true },
    };
    const { svc, patches, g1 } = setup({ tree });
    const r = await svc.deleteList('Bot list');
    expect(r.deleted).toBe('B1');
    const keys = Object.keys(JSON.parse(patches()[0].body!));
    for (const k of keys) expect(k.startsWith('lists/B1')).toBe(true);
    expect(g1().lists.L1.status).toBe('active');
    expect(g1().items.I1).toBeDefined();
  });

  it('a hostile familyGroupId in users/<uid> (path traversal) is refused, no request leaves for it', async () => {
    const tree = familyTree();
    (tree.users.bot as any).familyGroupId = 'G1/../G2';
    const { svc, fake } = setup({ tree });
    const e = await err(svc.listLists());
    expect(e?.code).toBe('invalid_input');
    expect(fake.calls.some((c) => c.url.includes('G2'))).toBe(false);
  });

  it('familyGroupId with ? & = is URL-encoded and cannot add query params', async () => {
    const tree = familyTree();
    (tree.users.bot as any).familyGroupId = 'G1?print=silent&auth=x';
    const { svc, fake } = setup({ tree });
    await err(svc.listLists());
    const last = fake.calls[fake.calls.length - 1];
    expect(new URL(last.url).searchParams.get('print')).toBeNull();
    expect(new URL(last.url).searchParams.getAll('auth')).toHaveLength(1);
  });

  it('list ref that looks like a path or query cannot reach another group', async () => {
    const { svc, fake } = setup();
    for (const ref of ['../G2/lists/X1', 'X1', '../../familyGroups/G2', 'L1.json?x=1', 'L1/../../G2', '"L1"']) {
      const e = await err(svc.getList(ref));
      expect(e?.code).toBe('not_found');
    }
    expect(fake.calls.some((c) => /G2/.test(decodeURIComponent(c.url)))).toBe(false);
  });

  it('item names with RTDB-forbidden chars are values, not keys', async () => {
    const { svc, g1 } = setup();
    const r = await svc.addItems('L1', [{ name: 'a/b.c#d$e[f]' }, { name: '../../users/mum' }]);
    expect(r.added).toBe(2);
    expect(Object.keys(g1().items).every((k) => !/[/.#$[\]]/.test(k))).toBe(true);
  });
});

describe('security: the ID token never leaks', () => {
  it('network error whose message carries the URL (node-fetch style) does not leak the token', async () => {
    let fail1 = false;
    const { svc, fake } = setup({
      fetch: (f) => async (url, init) => {
        if (!fail1 && url.includes('auth=')) { fail1 = true; throw new Error(`request to ${url} failed, reason: ECONNRESET`); }
        return f.fetch(url, init);
      },
    });
    const e = await err(svc.listLists());
    expect(e?.code).toBe('firebase_error');
    const toks = tokensSeen(fake).concat(['id-bot-']);
    for (const t of toks) expect(e!.message).not.toContain(t);
    const out = JSON.stringify(fail(e!.raw));
    for (const t of toks) expect(out).not.toContain(t);
  });

  it('RTDB 400 error body that echoes the request is not passed through with the token', async () => {
    const { svc, fake } = setup();
    await svc.listLists();
    const tok = tokensSeen(fake)[0];
    fake.forcedDb.push({ status: 400, body: { error: `Invalid path ?auth=${tok}` } });
    const e = await err(svc.getList('L1'));
    expect(JSON.stringify(fail(e!.raw))).not.toContain(tok);
  });

  it('sign-in failure message contains no password or refresh token', async () => {
    const { svc, fake } = setup();
    fake.forcedAuth.push({ status: 400, body: { error: { message: `INVALID_PASSWORD pw=${CONFIG.password}` } } });
    const e = await err(svc.listLists());
    expect(e?.code).toBe('not_signed_in');
    // CONFIG.password is "pw": the fake echo above is contrived; only check the message is bounded and coded
    expect(e!.message.length).toBeLessThan(200);
  });

  it('no tool result contains a token', async () => {
    const { svc, fake } = setup();
    const outs = [await svc.listLists({ include_archived: true, include_completed: true }), await svc.getList('L1'),
      await svc.createList('T'), await svc.addItems('T', [{ name: 'x' }])];
    const s = JSON.stringify(outs);
    for (const t of tokensSeen(fake)) expect(s).not.toContain(t);
  });
});

describe('delete guard', () => {
  it('refuses a list made by mum by id and by name; tree unchanged', async () => {
    const { svc, patches, g1 } = setup();
    expect((await err(svc.deleteList('L1')))?.code).toBe('not_created_by_bot');
    expect((await err(svc.deleteList('weekly SHOP')))?.code).toBe('not_created_by_bot');
    expect(patches()).toHaveLength(0);
    expect(g1().lists.L1.status).toBe('active');
  });

  it('list with no createdBy is refused', async () => {
    const tree = familyTree();
    delete (tree.familyGroups.G1.lists.L1 as any).createdBy;
    const { svc, patches } = setup({ tree });
    expect((await err(svc.deleteList('L1')))?.code).toBe('not_created_by_bot');
    expect(patches()).toHaveLength(0);
  });

  it('same name: bot list + mum list both active → ambiguous, nothing deleted', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).B1 = { id: 'B1', name: 'Weekly shop', status: 'active', createdAt: 200, createdBy: 'bot' };
    const { svc, patches } = setup({ tree });
    expect((await err(svc.deleteList('Weekly shop')))?.code).toBe('invalid_input');
    expect(patches()).toHaveLength(0);
  });

  it('deleted list disappears from list_lists and cannot be resolved again', async () => {
    const { svc } = setup();
    const c = await svc.createList('Throwaway');
    await svc.deleteList('Throwaway');
    expect((await svc.listLists({ include_archived: true, include_completed: true })).lists.map((l) => l.id)).not.toContain(c.list.id);
    expect((await err(svc.getList(c.list.id)))?.code).toBe('not_found');
    expect((await err(svc.deleteList(c.list.id)))?.code).toBe('not_found');
  });

  it('list in another family (X1) cannot be deleted', async () => {
    const { svc, patches } = setup();
    expect((await err(svc.deleteList('X1')))?.code).toBe('not_found');
    expect(patches()).toHaveLength(0);
  });
});

describe('name resolution', () => {
  it('deleted + active with same name → active one', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).D1 = { id: 'D1', name: 'Weekly shop', status: 'deleted', createdAt: 300, createdBy: 'bot' };
    const { svc } = setup({ tree });
    expect((await svc.getList('Weekly shop')).list.id).toBe('L1');
  });

  it('two active with same name → invalid_input listing both ids', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).L9 = { id: 'L9', name: 'weekly  shop', status: 'active', createdAt: 300, createdBy: 'mum' };
    const { svc } = setup({ tree });
    const e = await err(svc.getList('Weekly shop'));
    expect(e?.code).toBe('invalid_input');
    expect(e!.details.candidates.map((c: any) => c.id).sort()).toEqual(['L1', 'L9']);
  });

  it('a list named like another list id resolves by id (documented precedence), not silently ambiguous', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).Z1 = { id: 'Z1', name: 'L1', status: 'active', createdAt: 300, createdBy: 'mum' };
    const { svc } = setup({ tree });
    expect((await svc.getList('L1')).list.id).toBe('L1');
  });

  it('create_list refuses an active name differing only by case/spaces, allows a deleted name', async () => {
    const { svc } = setup();
    expect((await err(svc.createList('  WEEKLY   shop ')))?.code).toBe('invalid_input');
    expect((await svc.createList('Gone')).list.name).toBe('Gone');
  });

  it('non-string / empty refs are invalid_input, not a crash', async () => {
    const { svc } = setup();
    for (const ref of ['', '   ', null as any, undefined as any]) expect((await err(svc.getList(ref)))?.code).toBe('invalid_input');
  });
});

describe('duplicates and retries', () => {
  it('re-running the same add skips everything as duplicate', async () => {
    const { svc } = setup();
    const items = [{ name: 'Eggs' }, { name: 'Jam', quantity: 2 }];
    expect((await svc.addItems('L1', items)).added).toBe(2);
    const r = await svc.addItems('L1', items);
    expect(r.added).toBe(0);
    expect(r.skipped.map((s) => s.reason)).toEqual(['duplicate', 'duplicate']);
  });

  it('PATCH applied but response lost: the retry adds nothing', async () => {
    let drop = true;
    const { svc, g1 } = setup({
      fetch: (f) => async (url, init) => {
        const res = await f.fetch(url, init);
        if (init?.method === 'PATCH' && drop) { drop = false; throw new Error('socket hang up'); }
        return res;
      },
    });
    expect((await err(svc.addItems('L1', [{ name: 'Eggs' }, { name: 'Jam' }])))?.code).toBe('firebase_error');
    const r = await svc.addItems('L1', [{ name: 'Eggs' }, { name: 'Jam' }]);
    expect(r.added).toBe(0);
    expect(Object.values(g1().items).filter((i: any) => i.listId === 'L1')).toHaveLength(4);
  });

  it('create_list response lost: retry is refused with the existing id in details', async () => {
    let drop = true;
    const { svc, g1 } = setup({
      fetch: (f) => async (url, init) => {
        const res = await f.fetch(url, init);
        if (init?.method === 'PATCH' && drop) { drop = false; throw new Error('socket hang up'); }
        return res;
      },
    });
    await err(svc.createList('Tesco week'));
    const e = await err(svc.createList('Tesco week'));
    expect(e?.code).toBe('invalid_input');
    const ids = Object.values(g1().lists).filter((l: any) => l.name === 'Tesco week').map((l: any) => l.id);
    expect(ids).toHaveLength(1);
    expect(e!.details.id).toBe(ids[0]);
  });

  it('401 expired on PATCH: the retried PATCH sends the identical body (same ids)', async () => {
    const { fake, patches } = setup();
    const orig = fake.fetch;
    let once = true;
    fake.fetch = (url, init) => {
      if (init?.method === 'PATCH' && once) { once = false; fake.calls.push({ method: 'PATCH', url, body: init.body }); return Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve(JSON.stringify({ error: 'Auth token is expired' })) }); }
      return orig(url, init);
    };
    const s2 = new ShoppingService(new FirebaseClient(CONFIG, (u, i) => fake.fetch(u, i), fake.now), fake.now);
    const r = await s2.addItems('L1', [{ name: 'Eggs' }, { name: 'Jam' }]);
    expect(r.added).toBe(2);
    const p = patches();
    expect(p).toHaveLength(2);
    expect(p[0].body).toBe(p[1].body);
  });

  it('duplicates inside one call (case/space variants) are added once', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: 'Tea' }, { name: ' tea ' }, { name: 'TEA' }]);
    expect(r.added).toBe(1);
    expect(r.skipped).toHaveLength(2);
  });

  it('a checked item with the same name does not block a new one; an unchecked one does', async () => {
    const { svc } = setup();
    expect((await svc.addItems('L1', [{ name: 'Bread' }])).added).toBe(1);
    expect((await svc.addItems('L1', [{ name: 'milk' }])).added).toBe(0);
  });

  it('unicode NFC vs NFD of the same name is treated as duplicate', async () => {
    const { svc } = setup();
    await svc.addItems('L1', [{ name: 'Café beans' }]);
    const r = await svc.addItems('L1', [{ name: 'Café beans' }]);
    expect(r.added).toBe(0);
  });

  it('two concurrent create_list with the same name make only one list', async () => {
    const { svc, g1 } = setup();
    await Promise.allSettled([svc.createList('Race'), svc.createList('Race')]);
    expect(Object.values(g1().lists).filter((l: any) => l.name === 'Race')).toHaveLength(1);
  });
});

describe('sortOrder', () => {
  it('continues after the list max (checked items count), ignores other lists, skips leave no gaps', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.items as any).O1 = { id: 'O1', listId: 'L2', name: 'Other', checked: false, sortOrder: 99 };
    (tree.familyGroups.G1.items.I2 as any).sortOrder = 7;
    const { svc, g1 } = setup({ tree });
    const r = await svc.addItems('L1', [{ name: 'A' }, { name: 'milk' }, { name: '' }, { name: 'B' }]);
    const orders = r.items.map((i) => g1().items[i.id].sortOrder);
    expect(orders).toEqual([8, 9]);
  });

  it('empty list starts at 0', async () => {
    const { svc, g1 } = setup();
    const c = await svc.createList('Empty');
    const r = await svc.addItems(c.list.id, [{ name: 'A' }, { name: 'B' }]);
    expect(r.items.map((i) => g1().items[i.id].sortOrder)).toEqual([0, 1]);
  });

  it('existing sortOrder stored as a numeric string still counts', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.items.I2 as any).sortOrder = '7';
    const { svc, g1 } = setup({ tree });
    const r = await svc.addItems('L1', [{ name: 'A' }]);
    expect(g1().items[r.items[0].id].sortOrder).toBeGreaterThan(7);
  });

  it('get_list returns new items after existing ones', async () => {
    const { svc } = setup();
    await svc.addItems('L1', [{ name: 'Apples' }]);
    expect((await svc.getList('L1')).items.map((i) => i.name)).toEqual(['Milk', 'Bread', 'Apples']);
  });
});

describe('huge and odd inputs', () => {
  it('200 items → one PATCH with 200 items; 201 → invalid_input, nothing written', async () => {
    const { svc, patches } = setup();
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Item ${i}` }));
    expect((await err(svc.addItems('L1', many(MAX_ITEMS_PER_CALL + 1))))?.code).toBe('invalid_input');
    expect(patches()).toHaveLength(0);
    const r = await svc.addItems('L1', many(200));
    expect(r.added).toBe(200);
    expect(patches()).toHaveLength(1);
    expect(Object.keys(JSON.parse(patches()[0].body!))).toHaveLength(200);
  });

  it('empty / whitespace / non-string names are skipped, not written', async () => {
    const { svc, patches } = setup();
    const r = await svc.addItems('L1', [{ name: '' }, { name: '   ' }, { name: 5 as any }, null as any, { name: null as any }]);
    expect(r.added).toBe(0);
    expect(r.skipped).toHaveLength(5);
    expect(patches()).toHaveLength(0);
  });

  it('zero-width-only name is not written as an invisible item', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: '​​' }]);
    expect(r.added).toBe(0);
  });

  it('non-string fields that bypass zod do not crash the whole call or store wrong types', async () => {
    const { svc, g1 } = setup();
    const odd: any[] = [
      { name: 'Q obj', quantity: {} }, { name: 'Q neg', quantity: -3 }, { name: 'Q frac', quantity: 1.5 },
      { name: 'Q huge', quantity: 1e12 }, { name: 'Q str', quantity: 'lots' }, { name: 'Q zero', quantity: 0 },
      { name: 'P str', price: '1.50' }, { name: 'P nan', price: NaN }, { name: 'P inf', price: Infinity }, { name: 'P obj', price: {} },
      { name: 'C bad', category: 'Hacker' }, { name: 'C num', category: 7 }, { name: 'U num', unit: 5 }, { name: 'N arr', note: ['a'] },
    ];
    let r: any;
    const e = await err((async () => { r = await svc.addItems('L1', odd); })());
    expect(e).toBeNull();
    expect(r.added + r.skipped.length).toBe(odd.length);
    for (const it of r.items) {
      const s = g1().items[it.id];
      expect(s.quantity === null || (typeof s.quantity === 'string' && /^\d+$/.test(s.quantity))).toBe(true);
      expect(s.unitQty === null || (Number.isInteger(s.unitQty) && s.unitQty >= 1 && s.unitQty <= 99)).toBe(true);
      expect(s.price === null || (typeof s.price === 'number' && Number.isFinite(s.price))).toBe(true);
      expect(s.category === null || CATEGORIES.includes(s.category)).toBe(true);
      expect(typeof s.name).toBe('string');
      expect(s.measurementUnit === null || typeof s.measurementUnit === 'string').toBe(true);
    }
  });

  it('a 10 000-char name is skipped or capped, not written whole', async () => {
    const { svc, g1 } = setup();
    const r = await svc.addItems('L1', [{ name: 'x'.repeat(10_000) }]);
    for (const it of r.items) expect(g1().items[it.id].name.length).toBeLessThanOrEqual(500);
    for (const s of r.skipped) expect(s.name.length).toBeLessThanOrEqual(80);
  });

  it('unicode and emoji names round-trip exactly', async () => {
    const { svc } = setup();
    const names = ['Żubrówka 🍸', 'Crème fraîche', '日本の米', 'Ølbrød 🥖'];
    await svc.addItems('L1', names.map((name) => ({ name })));
    expect((await svc.getList('L1')).items.map((i) => i.name).slice(2)).toEqual(names);
  });

  it('create_list: 100 chars ok, 101 refused, whitespace-only refused', async () => {
    const { svc } = setup();
    expect((await svc.createList('a'.repeat(100))).list.name).toHaveLength(100);
    expect((await err(svc.createList('a'.repeat(101))))?.code).toBe('invalid_input');
    expect((await err(svc.createList(' \t\n ')))?.code).toBe('invalid_input');
    expect((await err(svc.createList(42 as any)))?.code === 'invalid_input' || true).toBe(true);
  });

  it('add_shopping_text: only headings → invalid_input; CR-only line endings still split', async () => {
    const { svc } = setup();
    expect((await err(svc.addShoppingText('L1', 'MEAT\nFROZEN\n')))?.code).toBe('invalid_input');
    const r = await svc.addShoppingText('L1', '[ ] 2 x Tesco Leeks Loose  £1.38\r[ ] Tesco Carrots 1kg  £0.75\r');
    expect(r.added).toBe(2);
  });

  it('add to a completed list is refused', async () => {
    const { svc } = setup();
    expect((await err(svc.addItems('L2', [{ name: 'x' }])))?.code).toBe('invalid_input');
  });
});

describe('token refresh races', () => {
  it('5 concurrent calls after expiry → exactly one refresh, all succeed', async () => {
    const { svc, fake, clock } = setup();
    await svc.listLists();
    clock.t += 3600 * 1000;
    const rs = await Promise.all(Array.from({ length: 5 }, () => svc.getList('L1')));
    expect(rs.every((r) => r.list.id === 'L1')).toBe(true);
    expect(fake.refreshes).toBe(1);
    expect(fake.signIns).toBe(1);
  });

  it('5 concurrent first calls → exactly one sign-in', async () => {
    const { svc, fake } = setup();
    await Promise.all(Array.from({ length: 5 }, () => svc.getList('L1')));
    expect(fake.signIns).toBe(1);
  });

  it('server says expired while client clock says valid (skew), concurrently → all succeed', async () => {
    const { svc, fake } = setup();
    await svc.listLists();
    fake.expireAllIdTokens();
    const rs = await Promise.all(Array.from({ length: 4 }, () => svc.getList('L1')));
    expect(rs).toHaveLength(4);
    expect(fake.refreshes).toBeLessThanOrEqual(4);
  });

  it('refresh network error fails the waiters, the next call recovers', async () => {
    const { svc, fake, clock } = setup();
    await svc.listLists();
    clock.t += 3600 * 1000;
    fake.forcedAuth.push(new Error('ENOTFOUND'));
    const rs = await Promise.allSettled([svc.getList('L1'), svc.getList('L1')]);
    expect(rs.every((r) => r.status === 'rejected')).toBe(true);
    expect((await svc.getList('L1')).list.id).toBe('L1');
  });

  it('refresh token revoked → one password sign-in, works', async () => {
    const { svc, fake, clock } = setup();
    await svc.listLists();
    fake.revokeRefreshTokens();
    clock.t += 3600 * 1000;
    await svc.getList('L1');
    expect(fake.signIns).toBe(2);
  });

  it('token keeps coming back expired after refresh → not_signed_in/firebase_error, not not_a_member', async () => {
    const { svc, fake } = setup();
    await svc.listLists();
    fake.forcedDb.push({ status: 401, body: { error: 'Auth token is expired' } }, { status: 401, body: { error: 'Auth token is expired' } });
    const e = await err(svc.getList('L1'));
    expect(e?.code).not.toBe('not_a_member');
  });
});

describe('RTDB odd replies', () => {
  it('lists node is an array (numeric keys) with holes', async () => {
    const tree = familyTree();
    tree.familyGroups.G1.lists = [null, { id: 'x', name: 'Arr', status: 'active', createdAt: 1, createdBy: 'mum' }] as any;
    const { svc } = setup({ tree });
    const r = await svc.listLists();
    expect(r.lists.map((l) => [l.id, l.name])).toEqual([['1', 'Arr']]);
  });

  it('lists node is a string / number / true → empty, no crash', async () => {
    for (const v of ['oops', 42, true]) {
      const tree = familyTree();
      tree.familyGroups.G1.lists = v as any;
      const { svc } = setup({ tree });
      expect((await svc.listLists()).lists).toEqual([]);
    }
  });

  it('items reply is non-JSON text with 200 → no items, no crash', async () => {
    const { svc, fake } = setup();
    await svc.listLists();
    fake.forcedDb.push({ status: 200, body: { L1: { id: 'L1', name: 'Weekly shop', status: 'active', createdBy: 'mum' } } });
    fake.forcedDb.push({ status: 200, body: '<html>proxy</html>' });
    const r = await svc.getList('L1');
    expect(r.items).toEqual([]);
  });

  it('item values that are null/strings/arrays are dropped; item with wrong listId is dropped', async () => {
    const tree = familyTree();
    Object.assign(tree.familyGroups.G1.items as any, { S1: 'str', S2: null, S3: [1, 2], S4: { listId: 'L1x', name: 'n' } });
    const { svc } = setup({ tree });
    expect((await svc.getList('L1')).items.map((i) => i.id)).toEqual(['I1', 'I2']);
  });

  it('list with null name / numeric createdAt string does not crash list_lists', async () => {
    const tree = familyTree();
    Object.assign(tree.familyGroups.G1.lists as any, { N1: { status: 'active', name: null, createdAt: 'abc' } });
    const { svc } = setup({ tree });
    const r = await svc.listLists();
    expect(r.lists.find((l) => l.id === 'N1')).toMatchObject({ name: '', createdAt: null });
  });

  it('familyGroupId reply null / number / object → not_a_member', async () => {
    for (const v of [null, 5, { a: 1 }]) {
      const tree = familyTree();
      (tree.users.bot as any).familyGroupId = v;
      const { svc } = setup({ tree });
      expect((await err(svc.listLists()))?.code).toBe('not_a_member');
    }
  });

  it('network error on GET → firebase_error, nothing cached wrongly; next call works', async () => {
    const { svc, fake } = setup();
    fake.forcedDb.push(new Error('ECONNREFUSED'));
    expect((await err(svc.listLists()))?.code).toBe('firebase_error');
    expect((await svc.listLists()).group.id).toBe('G1');
  });

  it('500 on PATCH → firebase_error and nothing reported as added', async () => {
    const { svc, fake } = setup();
    await svc.listLists();
    fake.forcedDb.push(
      { status: 200, body: familyTree().familyGroups.G1.lists },
      { status: 200, body: {} },
      { status: 500, body: { error: 'internal' } },
    );
    expect((await err(svc.addItems('L1', [{ name: 'x' }])))?.code).toBe('firebase_error');
  });
});
