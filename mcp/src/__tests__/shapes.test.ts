import {
  CATEGORIES, ShapeError, newId, buildList, buildItem, deleteListPatch, parseSize,
  sectionToCategory, isSectionLine, parseShoppingLine, parseShoppingText, MAX_NAME, MAX_QTY, stripRetailer, stripSellingWord,
} from '../shapes';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The task 218 list as it was handed over (team repo task218/recipes/shopping-list.txt, 3 Dec 2026).
const TESCO = readFileSync(join(__dirname, 'fixtures', 'tesco-218.txt'), 'utf8');

const UID = 'bot-uid';
const GROUP = '-NgroupKey123';
const NOW = 1764763200000;

describe('newId', () => {
  it('is a uuid v4 like the app makes, and new each time', () => {
    const a = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newId()).not.toBe(a);
  });
});

describe('buildList', () => {
  it('writes every field ShoppingListManager.createList writes, active and unlocked', () => {
    const l = buildList('  Tesco   week 3 Dec ', UID, GROUP, NOW, 'L1');
    expect(l).toEqual({
      id: 'L1', name: 'Tesco week 3 Dec', familyGroupId: GROUP, createdBy: UID, createdAt: NOW,
      status: 'active', completedAt: null, completedBy: null, receiptUrl: null, receiptData: null,
      isLocked: false, lockedBy: null, lockedByName: null, lockedByRole: null, lockedAt: null,
      budget: null, totalAmount: null, merchantName: null, purchaseDate: null, currency: null, archived: false,
    });
  });
  it('makes a fresh id when none is given', () => {
    expect(buildList('A', UID, GROUP, NOW).id).toMatch(/^[0-9a-f-]{36}$/);
  });
  it.each([
    ['', 'empty'], ['   ', 'empty'], ['\n\t', 'empty'], [42 as unknown as string, 'text'], ['x'.repeat(101), 'longer'],
  ])('refuses a bad name %p', (name, msg) => {
    expect(() => buildList(name, UID, GROUP, NOW)).toThrow(msg);
  });
  it('accepts a 100-character name, counting emoji as one', () => {
    expect(buildList('🍎'.repeat(100), UID, GROUP, NOW).name).toHaveLength(200);
  });
  it('strips control and zero-width characters', () => {
    expect(buildList('Tes\u0000co\u200b\nweek', UID, GROUP, NOW).name).toBe('Tes co week');
  });
  it.each([['', GROUP], [UID, ''], [UID, 'a/b'], [UID, 'a.b'], ['a$b', GROUP], [UID, '#x'], [UID, 'x[1]']])(
    'refuses a bad uid/group %p %p (would write outside the group path)', (uid, g) => {
      expect(() => buildList('A', uid, g, NOW)).toThrow(ShapeError);
    });
  it.each([0, -1, NaN, Infinity])('refuses timestamp %p (rules need createdAt > 0)', now => {
    expect(() => buildList('A', UID, GROUP, now)).toThrow('timestamp');
  });
  it('refuses an id with a slash', () => {
    expect(() => buildList('A', UID, GROUP, NOW, '../x')).toThrow('id');
  });
});

describe('buildItem', () => {
  const build = (input: Parameters<typeof buildItem>[0], id = 'I1') => buildItem(input, 'L1', UID, 7, NOW, id);

  it('a bare name: ×1, no size, no category, unchecked, not urgent', () => {
    expect(build({ name: 'Milk' })).toEqual({
      id: 'I1', listId: 'L1', name: 'Milk', quantity: null, price: null, checked: false, createdBy: UID,
      createdAt: NOW, updatedAt: NOW, category: null, sortOrder: 7, unitQty: 1,
      measurementUnit: null, measurementValue: null, isUrgent: false,
    });
  });
  it.each([[2, 2], ['3', 3], [' 4 ', 4], [null, 1], [undefined, 1], ['', 1], [99, 99]])(
    'quantity %p → unitQty %p', (q, n) => {
      expect(build({ name: 'Eggs', quantity: q as never }).unitQty).toBe(n);
    });
  it.each([0, -1, 1.5, 100, '2 x', 'two', '1e1', NaN])('refuses quantity %p', q => {
    expect(() => build({ name: 'Eggs', quantity: q as never })).toThrow(`1 to ${MAX_QTY}`);
  });
  it.each([
    ['500g', 500, 'g'], ['1kg', 1, 'kg'], ['1.5 L', 1.5, 'L'], ['330ml', 330, 'ml'], ['1l', 1, 'L'],
    ['2 litres', 2, 'L'], ['0,5kg', 0.5, 'kg'],
  ])('unit %p → size badge %p %p, name untouched', (unit, v, u) => {
    const it = build({ name: 'Rice', unit });
    expect([it.measurementValue, it.measurementUnit, it.name]).toEqual([v, u, 'Rice']);
  });
  it.each([['pack', 'Rolls pack'], ['4 pack', 'Rolls 4 pack'], ['each', 'Rolls each'], ['0g', 'Rolls 0g']])(
    'unit %p the app cannot show as a size goes into the name', (unit, name) => {
      const it = build({ name: 'Rolls', unit });
      expect([it.name, it.measurementUnit]).toEqual([name, null]);
    });
  it('note goes after the name in brackets', () => {
    expect(build({ name: 'Butter', note: 'skip if you have it' }).name).toBe('Butter (skip if you have it)');
  });
  it('a name that fits alone but not with its note is refused, not cut', () => {
    expect(() => build({ name: 'x'.repeat(95), note: 'too long' })).toThrow(`${MAX_NAME}`);
    expect(build({ name: 'x'.repeat(MAX_NAME) }).name).toHaveLength(MAX_NAME);
  });
  it.each([[1.5, 1.5], [0.725, 0.73], [0, 0], [null, null]])('price %p → %p', (p, out) => {
    expect(build({ name: 'A', price: p }).price).toBe(out);
  });
  it.each([-0.01, 10001, NaN, '1.20' as unknown as number])('refuses price %p', p => {
    expect(() => build({ name: 'A', price: p })).toThrow('price');
  });
  it('category is matched case-insensitively to the app id', () => {
    expect(build({ name: 'A', category: ' cooking & condiments ' }).category).toBe('Cooking & Condiments');
  });
  it.each(['Produce', 'Pantry', 'Veg', 'x'.repeat(500)])('refuses category %p (legacy or unknown)', c => {
    expect(() => build({ name: 'A', category: c })).toThrow('unknown category');
  });
  it('refuses a non-object, a missing name and a bad sortOrder', () => {
    expect(() => buildItem(null as never, 'L1', UID, 1, NOW)).toThrow('object');
    expect(() => build({} as never)).toThrow('item name');
    expect(() => buildItem({ name: 'A' }, 'L1', UID, NaN, NOW)).toThrow('sort');
  });
  it('refuses a list id or uid that would escape the path', () => {
    expect(() => buildItem({ name: 'A' }, '../lists', UID, 1, NOW)).toThrow('list id');
    expect(() => buildItem({ name: 'A' }, 'L1', 'a/b', 1, NOW)).toThrow('user');
  });
  it('what it builds has every field the rules require, with the right types', () => {
    const it = build({ name: 'A' });
    expect(typeof it.name).toBe('string');
    expect(typeof it.listId).toBe('string');
    expect(typeof it.createdBy).toBe('string');
    expect(typeof it.checked).toBe('boolean');
  });
});

describe('deleteListPatch', () => {
  it('sets only the list status to deleted, like ShoppingListManager.deleteList', () => {
    expect(deleteListPatch(buildList('A', UID, GROUP, NOW, 'L1'), UID, NOW)).toEqual({ 'lists/L1/status': 'deleted' });
  });
  it('refuses a list with no id or a path-escaping id', () => {
    expect(() => deleteListPatch({}, UID, NOW)).toThrow('no id');
    expect(() => deleteListPatch({ id: 'a/b' }, UID, NOW)).toThrow('list id');
  });
});

describe('parseSize', () => {
  it.each([['500g', { value: 500, unit: 'g' }], ['1 KG', { value: 1, unit: 'kg' }], ['pack', null], ['g', null], ['5 oz', null], ['999999g', null]])(
    '%p → %p', (t, out) => { expect(parseSize(t)).toEqual(out); });
});

describe('sectionToCategory / isSectionLine', () => {
  it.each([
    ['MEAT', 'Meat'], ['CUPBOARD', 'Tins & Packets'], ['FRUIT & VEG', 'Vegetables'], ['FROZEN', 'Frozen'],
    ['BAKERY', 'Bakery'], ['FRIDGE', 'Dairy'], ['SAUCES, SPICES & BASICS (last for weeks)', 'Cooking & Condiments'],
    ['fruit & veg', 'Vegetables'], ['TOYS', null], ['', null], ['MEATBALLS', null],
  ])('%p → %p', (h, c) => { expect(sectionToCategory(h)).toBe(c); });
  it('every category it returns is a real app category', () => {
    for (const h of ['MEAT', 'FISH', 'CUPBOARD', 'FRUIT', 'SALAD', 'FROZEN', 'BAKERY', 'FRIDGE', 'SAUCES', 'DRINKS', 'HOUSEHOLD']) {
      expect(CATEGORIES).toContain(sectionToCategory(h));
    }
  });
  it.each([['MEAT', true], ['SAUCES, SPICES & BASICS (last for weeks)', true], ['Tesco shop — 7 dinners', false], ['', false], ['[ ] MILK', false], ['123', false]])(
    'isSectionLine(%p) = %p', (l, b) => { expect(isSectionLine(l)).toBe(b); });
});

describe('parseShoppingLine', () => {
  it('quantity, size and per-unit price', () => {
    expect(parseShoppingLine('[ ] 2 x Tesco Coconut Milk 400ml  £1.50', 'CUPBOARD')).toEqual({
      name: 'Tesco Coconut Milk', quantity: 2, unit: '400ml', price: 0.75, category: 'Tins & Packets', note: null,
    });
  });
  it('trailing remark → note, with no section → no category', () => {
    expect(parseShoppingLine('[ ] Tesco Mayonnaise 450ml  £0.86  (skip if you have it)')).toEqual({
      name: 'Tesco Mayonnaise', quantity: 1, unit: '450ml', price: 0.86, category: null, note: 'skip if you have it',
    });
  });
  it('a bracket inside the name is not a note', () => {
    expect(parseShoppingLine('[ ] Tesco Very Fine Whole Green Beans 900g (frozen)  £1.07')).toMatchObject({
      name: 'Tesco Very Fine Whole Green Beans (frozen)', unit: '900g', note: null,
    });
  });
  it('keeps words after the size ("200g tin") and only the LAST size leaves the name', () => {
    expect(parseShoppingLine('[ ] 2 x Tesco Sweetcorn 200g tin  £1.00')).toMatchObject({ name: 'Tesco Sweetcorn tin', unit: '200g', price: 0.5 });
    expect(parseShoppingLine('[ ] Tesco Sausages 8 Pack 454g  £1.79')).toMatchObject({ name: 'Tesco Sausages 8 Pack', unit: '454g' });
  });
  it('no size, no price', () => {
    expect(parseShoppingLine('[ ] Garlic')).toEqual({ name: 'Garlic', quantity: 1, unit: null, price: null, category: null, note: null });
  });
  it('"1 Pint", "4 Pack", "20% Fat" stay in the name (not app units)', () => {
    expect(parseShoppingLine('[ ] Milk 1 Pint  £0.85')!.name).toBe('Milk 1 Pint');
    expect(parseShoppingLine('[ ] Beef Mince 20% Fat 500g  £3.50')).toMatchObject({ name: 'Beef Mince 20% Fat', unit: '500g' });
  });
  it('a size glued to a word is not a size ("V8g")', () => {
    expect(parseShoppingLine('[ ] Juice V8g')!.unit).toBeNull();
  });
  it.each(['', '   ', 'MEAT', 'Tesco shop — 7 dinners', '- Milk', 'Milk', '[ ]', '[ ]   ', '[ ] £1.00', null as never])(
    'not an item line: %p', l => { expect(parseShoppingLine(l)).toBeNull(); });
  it('a ticked box still counts, and "×" works like "x"', () => {
    expect(parseShoppingLine('[x] 3 × Limes Each  £0.69')).toMatchObject({ name: 'Limes Each', quantity: 3, price: 0.23 });
  });
  it('every item it returns passes buildItem', () => {
    for (const it of parseShoppingText(TESCO)) expect(() => buildItem(it, 'L1', UID, 1, NOW)).not.toThrow();
  });
});

describe('parseShoppingText on the task 218 Tesco list', () => {
  const items = parseShoppingText(TESCO);
  it('gives all 45 items', () => {
    expect(items).toHaveLength(45);
  });
  it('per-unit price × quantity adds up to the page total £72.91', () => {
    const pence = items.reduce((s, i) => s + Math.round((i.price ?? 0) * 100) * Number(i.quantity), 0);
    expect(pence).toBe(7291);
  });
  it('sections set categories: 3 meat, 6 cupboard, 13 veg, 1 frozen, 1 bakery, 3 dairy, 18 sauces', () => {
    const count: Record<string, number> = {};
    for (const i of items) count[String(i.category)] = (count[String(i.category)] ?? 0) + 1;
    expect(count).toEqual({ Meat: 3, 'Tins & Packets': 6, Vegetables: 13, Frozen: 1, Bakery: 1, Dairy: 3, 'Cooking & Condiments': 18 });
  });
  it('quantities: the 10 lines with more than one', () => {
    expect(items.filter(i => Number(i.quantity) > 1).map(i => `${i.quantity} ${i.name}`)).toEqual([
      '2 Tesco British Chicken Breast Fillets', '2 Tesco British Cumberland Sausages 8 Pack',
      '2 Tesco Naturally Sweet Sweetcorn tin', '2 Tesco Coconut Milk', '2 Tesco Tomato Passata',
      '2 Tesco Cannellini Beans in Water', '2 Tesco Red Peppers Each', '2 Tesco Leeks Loose',
      '2 Tesco Sliced Mushrooms', '3 Tesco Limes Each',
    ]);
  });
  it('7 "skip if you have it" notes', () => {
    expect(items.filter(i => i.note === 'skip if you have it')).toHaveLength(7);
  });
  it('names are unique, so add_items duplicate-skip never drops one of them', () => {
    expect(new Set(items.map(i => i.name)).size).toBe(45);
  });
  it('handles Windows line ends, empty and junk text', () => {
    expect(parseShoppingText(TESCO.replace(/\n/g, '\r\n'))).toHaveLength(45);
    expect(parseShoppingText('')).toEqual([]);
    expect(parseShoppingText(null as never)).toEqual([]);
    expect(parseShoppingText('x'.repeat(100000))).toEqual([]);
  });
  it('a heading resets the category; an unknown heading clears it', () => {
    expect(parseShoppingText('MEAT\n[ ] Ham\nTOYS\n[ ] Ball').map(i => i.category)).toEqual(['Meat', null]);
  });
});

describe('small branches', () => {
  it('sectionToCategory of a non-string is null', () => {
    expect(sectionToCategory(undefined as never)).toBeNull();
  });
  it('an empty "()" after the price is dropped, not a note', () => {
    expect(parseShoppingLine('[ ] Salt 70g  £1.15  ()')).toMatchObject({ name: 'Salt', note: null, price: 1.15 });
  });
});

// Round trip through the app's own Firebase → domain mappers: what the phone builds from what we write.
import { mapFirebaseItem, mapFirebaseList } from '../../../src/services/storage/firebaseMappers';
// CategoryService pulls in React Native, so read its category table as text: { id: 'Fruit', …, legacy: true }.
const APP_CATEGORIES = [...readFileSync(join(__dirname, '../../../src/services/CategoryService.ts'), 'utf8')
  .matchAll(/\{ id: '([^']+)'[^}]*\}/g)]
  .filter(m => !/legacy: true/.test(m[0])).map(m => m[1]);

describe('round trip through the app mappers', () => {
  // RTDB drops null fields on write, so the app sees the payload without them.
  const viaRtdb = <T extends object>(v: T) => JSON.parse(JSON.stringify(v, (_k, x) => (x === null ? undefined : x)));

  it('a list reads back active, unlocked, named, in the group, created by the bot', () => {
    const list = buildList('Tesco week 3 Dec', UID, GROUP, NOW, 'L1');
    const { id, ...payload } = viaRtdb(list);
    expect(mapFirebaseList(id, payload, 'other-group')).toMatchObject({
      id: 'L1', name: 'Tesco week 3 Dec', familyGroupId: GROUP, createdBy: UID, createdAt: NOW,
      status: 'active', isLocked: false, archived: false, receiptData: null, budget: null,
    });
  });

  it('every Tesco item reads back with its name, ×N, size, unit price and category', () => {
    const items = parseShoppingText(TESCO);
    items.forEach((input, n) => {
      const fb = buildItem(input, 'L1', UID, n, NOW, `I${n}`);
      const { id, listId, ...payload } = viaRtdb(fb);
      const app = mapFirebaseItem(id, listId, payload);
      expect(app).toMatchObject({
        id: `I${n}`, listId: 'L1', checked: false, isUrgent: false, sortOrder: n,
        unitQty: Number(input.quantity), price: input.price, category: input.category,
        measurementValue: fb.measurementValue, measurementUnit: fb.measurementUnit, quantity: null,
      });
      expect(app.name.startsWith(stripSellingWord(stripRetailer(input.name)))).toBe(true);
      expect(app.name).not.toMatch(/^Tesco/);
    });
  });

  it('our categories are exactly the app categories that are not legacy', () => {
    expect([...CATEGORIES].sort()).toEqual([...APP_CATEGORIES].sort());
  });
});

describe('linus review #16389 break cases', () => {
  it('bidi controls are stripped (no right-to-left spoofing on the phone)', () => {
    const rlo = String.fromCharCode(0x202e), lri = String.fromCharCode(0x2066), pdi = String.fromCharCode(0x2069);
    expect(buildItem({ name: `${rlo}evil` }, 'L1', UID, 1, NOW).name).toBe('evil');
    expect(buildList(`a${lri}b${pdi}c`, UID, GROUP, NOW).name).toBe('a b c');
  });
  it('"2 x  £3" has no name, so it is not an item', () => {
    expect(parseShoppingLine('[ ] 2 x  £3')).toBeNull();
    expect(parseShoppingLine('[ ] 2x')).toBeNull();
  });
  it('several remarks after the price are all notes, and the price is kept', () => {
    expect(parseShoppingLine('[ ] Pizza 1.5kg £3 (skip if you have it) (x)')).toMatchObject({
      name: 'Pizza', unit: '1.5kg', price: 3, note: 'skip if you have it; x',
    });
  });
  it('"100 x Eggs" keeps the count, so buildItem refuses it with a reason', () => {
    const it = parseShoppingLine('[ ] 100 x Eggs £10')!;
    expect(it).toMatchObject({ name: 'Eggs', quantity: 100 });
    expect(() => buildItem(it, 'L1', UID, 1, NOW)).toThrow('1 to 99');
  });
});

describe('store name left out of item names (USER #16428)', () => {
  it.each([
    ['Tesco Carrots', 'Carrots'], ['TESCO Beef Mince 20% Fat', 'Beef Mince 20% Fat'], ["Sainsbury's Milk", 'Milk'],
    ['Tesco - Bread', 'Bread'], ['Co-op Eggs', 'Eggs'], ['M&S Chicken', 'Chicken'], ['Essential Waitrose Rice', 'Rice'],
    ['Tesco', 'Tesco'], ['Tescos', 'Tescos'], ['Lee Kum Kee Hoisin Sauce', 'Lee Kum Kee Hoisin Sauce'],
    ['Saxa Table Salt', 'Saxa Table Salt'], ['Spartan Apples', 'Spartan Apples'], ['Milk Tesco', 'Milk Tesco'],
    ['Aldiana Pasta', 'Aldiana Pasta'], ['JS Bread', 'JS Bread'], ['Cp Rolls', 'Cp Rolls'],
  ])('%p → %p', (inp, out) => { expect(stripRetailer(inp)).toBe(out); });
  it('buildItem applies it, before the note', () => {
    expect(buildItem({ name: 'Tesco Mayonnaise', note: 'skip if you have it' }, 'L1', UID, 1, NOW).name).toBe('Mayonnaise (skip if you have it)');
  });
  it('the 45 Tesco items: no name starts with Tesco, brands kept', () => {
    const names = parseShoppingText(TESCO).map(i => buildItem(i, 'L1', UID, 1, NOW).name);
    expect(names.filter(n => /^tesco/i.test(n))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['Chicken Stock Cubes 10 Pack', 'Lee Kum Kee Hoisin Sauce', 'Saxa Table Salt Mini Pot (skip if you have it)', 'Granulated Sugar (skip if you have it)']));
    expect(new Set(names).size).toBe(45);
  });
});

describe('trailing "Each" / "Loose" left out (USER #16442)', () => {
  it.each([
    ['Red Peppers Each', 'Red Peppers'], ['Leeks Loose', 'Leeks'], ['Limes each', 'Limes'], ['Bananas, loose', 'Bananas'],
    ['Avocado - Each.', 'Avocado'], ['Loose Leaf Tea', 'Loose Leaf Tea'], ['Each', 'Each'], ['Loose', 'Loose'],
    ['Garlic 4 Pack', 'Garlic 4 Pack'], ['Lettuce Twin Pack', 'Lettuce Twin Pack'], ['Peaches', 'Peaches'], ['Mongoose', 'Mongoose'],
  ])('%p → %p', (inp, out) => { expect(stripSellingWord(inp)).toBe(out); });
  it('buildItem: "Tesco Red Peppers Each" ×2 → "Red Peppers", note still after it', () => {
    expect(buildItem({ name: 'Tesco Red Peppers Each', quantity: 2 }, 'L1', UID, 1, NOW).name).toBe('Red Peppers');
    expect(buildItem({ name: 'Tesco Limes Each', note: 'ripe' }, 'L1', UID, 1, NOW).name).toBe('Limes (ripe)');
  });
  it('the 45 Tesco items: none ends in Each/Loose, still 45 unique', () => {
    const names = parseShoppingText(TESCO).map(i => buildItem(i, 'L1', UID, 1, NOW).name);
    expect(names.filter(n => /(each|loose)$/i.test(n))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['Red Peppers', 'Leeks', 'Limes', 'Garlic 4 Pack']));
    expect(new Set(names).size).toBe(45);
  });
});
