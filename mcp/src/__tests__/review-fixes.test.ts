/** Tests for the fixes from ada's review #16397 (each fails on b7bc4a2). */
import { FirebaseClient, redact } from '../firebase';
import { ShoppingService } from '../service';
import { CONFIG, FakeFirebase, familyTree } from './fakeFirebase';

function setup(tree: any = familyTree()) {
  const fake = new FakeFirebase({ tree });
  const client = new FirebaseClient(CONFIG, fake.fetch);
  return { fake, client, svc: new ShoppingService(client, () => 5000), g1: () => fake.tree.familyGroups.G1 };
}

describe('redact', () => {
  it('strips auth/key/refresh_token query values and JWT-looking strings', () => {
    expect(redact('request to https://h/x.json?auth=abc.def&x=1 failed')).toBe('request to https://h/x.json?auth=[redacted]&x=1 failed');
    expect(redact('https://a?key=AIzaXYZ refresh_token=rt1 id_token=t')).toBe('https://a?key=[redacted] refresh_token=[redacted] id_token=[redacted]');
    expect(redact('token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig-part here')).toBe('token [redacted] here');
  });
  it('strips the exact secrets given, ignores short or empty ones', () => {
    expect(redact('pw is hunter2!', ['hunter2', '', null, 'ab'])).toBe('pw is [redacted]!');
    expect(redact(undefined as any)).toBe('');
  });
});

describe('no secret reaches a tool message', () => {
  it('a fetch error that quotes the URL (node-fetch style) loses the token', async () => {
    const { fake, client } = setup();
    await client.getUid();
    const orig = fake.fetch;
    fake.fetch = async (url, init) => { if (url.includes('fake-rtdb')) throw new Error(`request to ${url} failed, reason: ECONNRESET`); return orig(url, init); };
    const c2 = new FirebaseClient(CONFIG, fake.fetch);
    const e: any = await c2.get(['users', 'bot']).catch((x) => x);
    expect(e.code).toBe('firebase_error');
    expect(e.message).toContain('auth=[redacted]');
    expect(e.message).not.toMatch(/id-bot-\d/);
  });
  it('an RTDB error body that echoes the token is redacted', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.forcedDb.push({ status: 500, body: { error: 'bad request id-bot-1 ?auth=id-bot-1' } });
    const e: any = await client.get(['users', 'bot']).catch((x) => x);
    expect(e.message).not.toContain('id-bot-1');
  });
  it('a sign-in error that echoes the password or API key is redacted', async () => {
    const { fake, client } = setup();
    fake.forcedAuth.push({ status: 400, body: { error: { message: 'bad pw for test-key' } } });
    const e: any = await client.getUid().catch((x) => x);
    expect(e.message).not.toContain('test-key');
    fake.forcedAuth.push(new Error('connect to https://x?key=test-key failed'));
    const e2: any = await client.getUid().catch((x) => x);
    expect(e2.message).not.toContain('test-key');
  });
});

describe('writes are serialised', () => {
  it('two add_items with the same name sent together add it once', async () => {
    const { svc, g1 } = setup();
    await Promise.all([svc.addItems('L1', [{ name: 'Kale' }]), svc.addItems('L1', [{ name: 'Kale' }])]);
    expect(Object.values(g1().items).filter((i: any) => i.name === 'Kale')).toHaveLength(1);
  });
  it('a failed write does not block the next one', async () => {
    const { svc } = setup();
    await expect(svc.createList('')).rejects.toBeTruthy();
    await expect(svc.deleteList('Weekly shop')).rejects.toBeTruthy();
    await expect(svc.createList('After failure')).resolves.toBeTruthy();
  });
});

describe('sortOrder, NFC, bare CR', () => {
  it('a string sortOrder counts, new items go after it', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.items as any).I7 = { id: 'I7', listId: 'L1', name: 'Old', checked: false, sortOrder: '7', createdBy: 'mum' };
    (tree.familyGroups.G1.items as any).I8 = { id: 'I8', listId: 'L1', name: 'Junk', checked: false, sortOrder: 'x', createdBy: 'mum' };
    const { svc, g1 } = setup(tree);
    const r = await svc.addItems('L1', [{ name: 'New' }]);
    expect(g1().items[r.items[0].id].sortOrder).toBe(8);
  });
  it('a fractional max sortOrder gives a whole next number', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.items as any).I7 = { id: 'I7', listId: 'L1', name: 'Old', checked: false, sortOrder: 2.5, createdBy: 'mum' };
    const { svc, g1 } = setup(tree);
    const r = await svc.addItems('L1', [{ name: 'New' }]);
    expect(g1().items[r.items[0].id].sortOrder).toBe(3);
  });
  it('Café typed NFC and NFD is one item', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: 'Café' }, { name: 'Café' }]);
    expect(r.added).toBe(1);
    expect(r.skipped[0].reason).toBe('duplicate');
  });
  it('old-Mac text with bare \\r line ends parses', async () => {
    const { svc } = setup();
    const r = await svc.addShoppingText('L1', 'MEAT\r[ ] 2 x Tesco Beef 500g  £7.00\r[ ] Tesco Carrots 1kg  £0.75\r');
    expect(r.added).toBe(2);
  });
});

describe('duplicate identity = name + pack size (Codex P2 on PR #78)', () => {
  it('Milk 500g and Milk 1L are two items; the same pair again adds nothing', async () => {
    const { svc } = setup();
    const pair = [{ name: 'Oat Milk', unit: '500ml' }, { name: 'Oat Milk', unit: '1L' }];
    expect((await svc.addItems('L1', pair)).added).toBe(2);
    const again = await svc.addItems('L1', pair);
    expect(again.added).toBe(0);
    expect(again.skipped.map((s) => s.reason)).toEqual(['duplicate', 'duplicate']);
  });
  it('an existing sizeless Milk does not block Milk 2L, but blocks another sizeless milk', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: 'Milk', unit: '2L' }, { name: 'milk' }]);
    expect(r.items.map((i) => i.name)).toEqual(['Milk']);
    expect(r.skipped).toEqual([{ name: 'milk', reason: 'duplicate' }]);
  });
  it('1 L and 1000ml stay separate sizes, "1l" and "1 L" are the same', async () => {
    const { svc } = setup();
    const r = await svc.addItems('L1', [{ name: 'Water', unit: '1l' }, { name: 'Water', unit: '1 L' }, { name: 'Water', unit: '1000ml' }]);
    expect(r.added).toBe(2);
  });
});

describe('identity reads a size stored as a numeric string (ada #16445)', () => {
  it('existing Milk with measurementValue "2" + L blocks Milk 2L', async () => {
    const tree = familyTree();
    (tree.familyGroups.G1.items as any).I5 = { id: 'I5', listId: 'L1', name: 'Soy Milk', checked: false, measurementValue: '2', measurementUnit: 'L', createdBy: 'mum' };
    const { svc } = setup(tree);
    const r = await svc.addItems('L1', [{ name: 'Soy Milk', unit: '2L' }, { name: 'Soy Milk', unit: '1L' }]);
    expect(r.added).toBe(1);
    expect(r.skipped).toEqual([{ name: 'Soy Milk', reason: 'duplicate' }]);
  });
});
