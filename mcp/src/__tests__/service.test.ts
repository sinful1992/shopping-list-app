import * as fs from 'fs';
import * as path from 'path';
import { FirebaseClient } from '../firebase';
import { MAX_ITEMS_PER_CALL, ShoppingService } from '../service';
import { CONFIG, FakeFirebase, familyTree } from './fakeFirebase';

const TESCO = fs.readFileSync(path.join(__dirname, 'fixtures', 'tesco-218.txt'), 'utf8');

function setup(tree: any = familyTree()) {
  const fake = new FakeFirebase({ tree });
  const svc = new ShoppingService(new FirebaseClient(CONFIG, fake.fetch), () => 5000);
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH');
  return { fake, svc, patches, g1: () => fake.tree.familyGroups.G1 };
}

const err = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return { code: e.code, message: e.message, details: e.details }; } };

describe('context', () => {
  it('reads the group from the bot user; no family → not_a_member', async () => {
    const tree = familyTree();
    delete (tree.users.bot as any).familyGroupId;
    const { svc } = setup(tree);
    expect(await err(svc.listLists())).toMatchObject({ code: 'not_a_member' });
  });
  it('a bot removed from memberIds but with a stale familyGroupId gets not_a_member from the rules', async () => {
    const tree = familyTree();
    delete (tree.familyGroups.G1.memberIds as any).bot;
    const { svc } = setup(tree);
    expect(await err(svc.listLists())).toMatchObject({ code: 'not_a_member' });
    expect(await err(svc.createList('x'))).toMatchObject({ code: 'not_a_member' });
  });
  it('caches the context: one users/ read for several calls', async () => {
    const { fake, svc } = setup();
    await svc.listLists();
    await svc.getList('L1');
    expect(fake.calls.filter((c) => c.url.includes('/users/bot/familyGroupId')).length).toBe(1);
  });
});

describe('listLists', () => {
  it('shows active, non-archived lists newest first with counts; never deleted', async () => {
    const { svc } = setup();
    const r = await svc.listLists();
    expect(r.group).toEqual({ id: 'G1', name: 'The Family' });
    expect(r.lists).toEqual([{ id: 'L1', name: 'Weekly shop', status: 'active', createdAt: 100, createdBy: 'mum', itemCount: 2, uncheckedCount: 1 }]);
  });
  it('includes completed and archived on request, still never deleted; counts only for active', async () => {
    const { svc } = setup();
    const r = await svc.listLists({ include_completed: true, include_archived: true });
    expect(r.lists.map((l) => l.id)).toEqual(['L1', 'L4', 'L2']);
    expect(r.lists.find((l) => l.id === 'L2')!.itemCount).toBeNull();
  });
  it('an empty family, missing name, junk entries', async () => {
    const tree = familyTree();
    tree.familyGroups.G1.lists = { bad: 'string', L9: { name: 7 } } as any;
    delete (tree.familyGroups.G1 as any).name;
    const { svc } = setup(tree);
    const r = await svc.listLists();
    expect(r.group.name).toBeNull();
    expect(r.lists).toEqual([{ id: 'L9', name: '7', status: 'active', createdAt: null, createdBy: null, itemCount: 0, uncheckedCount: 0 }]);
  });
  it('no lists node at all', async () => {
    const tree = familyTree();
    delete (tree.familyGroups.G1 as any).lists;
    delete (tree.familyGroups.G1 as any).items;
    const { svc } = setup(tree);
    expect((await svc.listLists()).lists).toEqual([]);
  });
  it('a failing name read does not fail the listing', async () => {
    const { fake, svc } = setup();
    await svc.context();
    fake.forced.push({ status: 500, body: { error: 'x' } });
    expect((await svc.listLists()).group.name).toBeNull();
  });
  it('never shows another family\'s lists', async () => {
    const { svc } = setup();
    expect(JSON.stringify(await svc.listLists({ include_archived: true, include_completed: true }))).not.toContain('Secret');
  });
});

describe('getList', () => {
  it('by id, items in sortOrder with quantity from unitQty', async () => {
    const { svc } = setup();
    const r = await svc.getList('L1');
    expect(r.list).toEqual({ id: 'L1', name: 'Weekly shop', status: 'active' });
    expect(r.items).toEqual([
      { id: 'I1', name: 'Milk', quantity: 2, size: null, checked: false, category: 'Dairy', price: null },
      { id: 'I2', name: 'Bread', quantity: null, size: null, checked: true, category: null, price: null },
    ]);
  });
  it('by name, case and spaces ignored', async () => {
    const { svc } = setup();
    expect((await svc.getList('  weekly   SHOP ')).list.id).toBe('L1');
  });
  it('shows size and price; items without sortOrder go last by name', async () => {
    const tree = familyTree();
    Object.assign(tree.familyGroups.G1.items, {
      I8: { id: 'I8', listId: 'L1', name: 'Zed', checked: false, createdBy: 'mum' },
      I9: { id: 'I9', listId: 'L1', name: 'Apple', checked: false, createdBy: 'mum', measurementValue: 500, measurementUnit: 'g', price: 1.2, quantity: '3' },
    });
    const { svc } = setup(tree);
    const r = await svc.getList('L1');
    expect(r.items.map((i) => i.name)).toEqual(['Milk', 'Bread', 'Apple', 'Zed']);
    expect(r.items[2]).toMatchObject({ size: '500g', price: 1.2, quantity: '3' });
  });
  it('deleted lists are not found, by id or name', async () => {
    const { svc } = setup();
    expect(await err(svc.getList('L3'))).toMatchObject({ code: 'not_found' });
    expect(await err(svc.getList('Gone'))).toMatchObject({ code: 'not_found' });
  });
  it('another family\'s list id is not found (group is never an input)', async () => {
    const { svc } = setup();
    expect(await err(svc.getList('X1'))).toMatchObject({ code: 'not_found' });
  });
  it('empty ref → invalid_input; a ref with path characters is just not found', async () => {
    const { svc } = setup();
    expect(await err(svc.getList('  '))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.getList('../G2/lists/X1'))).toMatchObject({ code: 'not_found' });
  });
  it('two lists with one name: the active one wins; two active → invalid_input with candidates', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.lists as any).L5 = { id: 'L5', name: 'Weekly Shop', status: 'completed', createdAt: 1, createdBy: 'mum' };
    const a = setup(tree);
    expect((await a.svc.getList('weekly shop')).list.id).toBe('L1');
    (tree.familyGroups.G1.lists as any).L6 = { id: 'L6', name: 'weekly shop', status: 'active', createdAt: 2, createdBy: 'mum' };
    const b = setup(tree);
    const e = await err(b.svc.getList('Weekly shop'));
    expect(e).toMatchObject({ code: 'invalid_input' });
    expect(e!.details.candidates.map((c: any) => c.id).sort()).toEqual(['L1', 'L5', 'L6']);
  });
  it('the items query asks the server for this list only', async () => {
    const { fake, svc } = setup();
    await svc.getList('L1');
    const q = fake.calls.find((c) => c.url.includes('/items.json'))!;
    expect(new URL(q.url).searchParams.get('orderBy')).toBe('"listId"');
    expect(new URL(q.url).searchParams.get('equalTo')).toBe('"L1"');
  });
});

describe('createList', () => {
  it('writes one list under the bot\'s family with the bot as creator', async () => {
    const { svc, patches, g1 } = setup();
    const r = await svc.createList('  Tesco   week 3 Dec ');
    expect(r.list.name).toBe('Tesco week 3 Dec');
    const l = g1().lists[r.list.id];
    expect(l).toMatchObject({ id: r.list.id, name: 'Tesco week 3 Dec', status: 'active', createdBy: 'bot', familyGroupId: 'G1', createdAt: 5000 });
    expect(patches()).toHaveLength(1);
    expect(Object.keys(JSON.parse(patches()[0].body!))).toEqual([`lists/${r.list.id}`]);
  });
  it.each(['', '   ', 'x'.repeat(101)])('refuses name %j', async (n) => {
    const { svc, patches } = setup();
    expect(await err(svc.createList(n))).toMatchObject({ code: 'invalid_input' });
    expect(patches()).toHaveLength(0);
  });
  it('accepts 100 chars and unicode', async () => {
    const { svc } = setup();
    expect((await svc.createList('x'.repeat(100))).list.name).toHaveLength(100);
    expect((await svc.createList('Šeštadienio pirkiniai 🛒')).list.name).toBe('Šeštadienio pirkiniai 🛒');
  });
  it('refuses a name an active list has, allows one only a completed/deleted list has', async () => {
    const { svc } = setup();
    expect(await err(svc.createList('WEEKLY SHOP'))).toMatchObject({ code: 'invalid_input', details: { id: 'L1' } });
    await expect(svc.createList('Old shop')).resolves.toBeTruthy();
    await expect(svc.createList('Gone')).resolves.toBeTruthy();
  });
  it('null name is invalid', async () => {
    const { svc } = setup();
    expect(await err(svc.createList(null as any))).toMatchObject({ code: 'invalid_input' });
  });
});

describe('addItems', () => {
  it('adds items after the current max sortOrder in one PATCH', async () => {
    const { svc, patches, g1 } = setup();
    const r = await svc.addItems('Weekly shop', [{ name: 'Carrots 1kg', quantity: 1 }, { name: 'Leeks', quantity: 2, category: 'Vegetables' }]);
    expect(r.added).toBe(2);
    expect(r.skipped).toEqual([]);
    const added = r.items.map((i) => g1().items[i.id]);
    expect(added.map((i: any) => [i.name, i.sortOrder, i.listId, i.createdBy, i.checked])).toEqual([
      ['Carrots 1kg', 2, 'L1', 'bot', false], ['Leeks', 3, 'L1', 'bot', false],
    ]);
    expect(patches()).toHaveLength(1);
  });
  it('skips names already unchecked in the list and repeats inside the call; a checked one is not a duplicate', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: 'milk' }, { name: 'Bread' }, { name: 'Eggs' }, { name: ' eggs ' }]);
    expect(r.items.map((i) => i.name)).toEqual(['Bread', 'Eggs']);
    expect(r.skipped).toEqual([{ name: 'Milk', reason: 'duplicate' }, { name: 'eggs', reason: 'duplicate' }].map((s, i) => i === 0 ? { name: 'milk', reason: 'duplicate' } : s));
  });
  it('running the same add twice does not double it (retry safety)', async () => {
    const { svc, g1 } = setup();
    const items = [{ name: 'A' }, { name: 'B' }];
    await svc.addItems('L1', items);
    const again = await svc.addItems('L1', items);
    expect(again.added).toBe(0);
    expect(again.skipped.map((s) => s.reason)).toEqual(['duplicate', 'duplicate']);
    expect(Object.values(g1().items).filter((i: any) => i.listId === 'L1')).toHaveLength(4);
  });
  it('nothing to add → no PATCH at all', async () => {
    const { svc, patches } = setup();
    await svc.addItems('L1', [{ name: 'Milk' }, { name: '  ' }]);
    expect(patches()).toHaveLength(0);
  });
  it('empty and over-long names are skipped with a reason', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: '' }, { name: 'y'.repeat(201) }, { name: 5 as any }, null as any, { name: 'ok' }]);
    expect(r.added).toBe(1);
    expect(r.skipped.map((s) => s.reason)).toEqual(['empty name', 'item name is longer than 100 characters', 'empty name', 'empty name']);
  });
  it('bad quantity, unknown category, bad price: that item is skipped with the shapes reason, the rest are added', async () => {
    const { svc, g1 } = setup();
    const r = await svc.addItems('L1', [
      { name: 'a', quantity: 0 }, { name: 'b', quantity: 2.5 }, { name: 'c', category: 'Produce' },
      { name: 'd', price: -1 }, { name: 'e', quantity: 3, unit: '500g', category: 'vegetables', price: 0.5 },
    ]);
    expect(r.added).toBe(1);
    expect(r.skipped.map((x) => x.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(r.skipped[2].reason).toContain('unknown category');
    expect(g1().items[r.items[0].id]).toMatchObject({ name: 'e', unitQty: 3, measurementValue: 500, measurementUnit: 'g', category: 'Vegetables', price: 0.5 });
  });
  it('an unexpected (non-shape) error from buildItem is not swallowed', async () => {
    const shapes = require('../shapes');
    const spy = jest.spyOn(shapes, 'buildItem').mockImplementation(() => { throw new Error('bug'); });
    const { svc } = setup();
    await expect(svc.addItems('L1', [{ name: 'x' }])).rejects.toThrow('bug');
    spy.mockRestore();
  });
  it('a list name that is only invisible characters is invalid_input from shapes', async () => {
    const { svc } = setup();
    expect(await err(svc.createList('\u200b\u200b'))).toMatchObject({ code: 'invalid_input' });
  });
  it('refuses empty, non-array and over-limit item lists', async () => {
    const { svc } = setup();
    expect(await err(svc.addItems('L1', []))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.addItems('L1', 'x' as any))).toMatchObject({ code: 'invalid_input' });
    const many = Array.from({ length: MAX_ITEMS_PER_CALL + 1 }, (_, i) => ({ name: `n${i}` }));
    expect(await err(svc.addItems('L1', many))).toMatchObject({ code: 'invalid_input' });
  });
  it('accepts exactly the limit in one write', async () => {
    const { svc, patches } = setup();
    const many = Array.from({ length: MAX_ITEMS_PER_CALL }, (_, i) => ({ name: `n${i}` }));
    expect((await svc.addItems('L1', many)).added).toBe(MAX_ITEMS_PER_CALL);
    expect(patches()).toHaveLength(1);
  });
  it('refuses completed and unknown lists', async () => {
    const { svc } = setup();
    expect(await err(svc.addItems('Old shop', [{ name: 'x' }]))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.addItems('nope', [{ name: 'x' }]))).toMatchObject({ code: 'not_found' });
  });
  it('first items in an empty list start at sortOrder 0', async () => {
    const { svc, g1 } = setup();
    const { list } = await svc.createList('Fresh');
    const r = await svc.addItems(list.id, [{ name: 'a' }]);
    expect(g1().items[r.items[0].id].sortOrder).toBe(0);
  });
  it('a write the rules refuse leaves nothing behind', async () => {
    const { fake, svc, g1 } = setup();
    await svc.context();
    const before = JSON.stringify(g1().items);
    // Bot removed from the family between the read and the write.
    const orig = fake.fetch;
    fake.fetch = (url, init) => { if (init?.method === 'PATCH') delete fake.tree.familyGroups.G1.memberIds.bot; return orig(url, init); };
    const svc2 = new ShoppingService(new FirebaseClient(CONFIG, fake.fetch), () => 5000);
    expect(await err(svc2.addItems('L1', [{ name: 'new' }]))).toMatchObject({ code: 'not_a_member' });
    expect(JSON.stringify(g1().items)).toBe(before);
  });
});

describe('add_shopping_text with the task 218 Tesco list', () => {
  it('adds all 45 lines to a new list', async () => {
    const { svc, g1, patches } = setup();
    const { list } = await svc.createList('Tesco week 3 Dec');
    const r = await svc.addShoppingText(list.id, TESCO);
    expect(r.added).toBe(45);
    expect(r.skipped).toEqual([]);
    const items = Object.values(g1().items).filter((i: any) => i.listId === list.id) as any[];
    expect(items).toHaveLength(45);
    expect(new Set(items.map((i) => i.sortOrder)).size).toBe(45);
    expect(patches()).toHaveLength(2);
  });
  it('a second run adds nothing', async () => {
    const { svc } = setup();
    const { list } = await svc.createList('Tesco week 3 Dec');
    await svc.addShoppingText(list.id, TESCO);
    expect((await svc.addShoppingText(list.id, TESCO)).added).toBe(0);
  });
  it('reports bracket lines it cannot parse, ignores prose', async () => {
    const { svc } = setup();
    const r = await svc.addShoppingText('L1', 'Intro text\nMEAT\n[ ] 2 x Tesco Thing 500g  £2.00\n[ ] £2.00\n');
    expect(r.added).toBe(1);
    expect(r.skipped).toEqual([{ name: '[ ] £2.00', reason: 'could not parse' }]);
  });
  it('refuses empty text, text with no items, huge text', async () => {
    const { svc } = setup();
    expect(await err(svc.addShoppingText('L1', '  \n'))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.addShoppingText('L1', 'just words'))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.addShoppingText('L1', 'x'.repeat(100_001)))).toMatchObject({ code: 'invalid_input' });
    expect(await err(svc.addShoppingText('L1', 5 as any))).toMatchObject({ code: 'invalid_input' });
  });
});

describe('deleteList', () => {
  it('deletes a list the bot made the way the app does', async () => {
    const { svc, g1 } = setup();
    const { list } = await svc.createList('Claude test — delete me');
    await svc.addItems(list.id, [{ name: 'a' }]);
    expect(await svc.deleteList(list.id)).toEqual({ deleted: list.id, name: 'Claude test — delete me' });
    expect(g1().lists[list.id].status).toBe('deleted');
    expect((await svc.listLists()).lists.map((l) => l.id)).not.toContain(list.id);
  });
  it('refuses a list the family made, and changes nothing', async () => {
    const { svc, patches, g1 } = setup();
    expect(await err(svc.deleteList('Weekly shop'))).toMatchObject({ code: 'not_created_by_bot' });
    expect(patches()).toHaveLength(0);
    expect(g1().lists.L1.status).toBe('active');
  });
  it('an already deleted list is not found', async () => {
    const { svc } = setup();
    expect(await err(svc.deleteList('L3'))).toMatchObject({ code: 'not_found' });
  });
});
