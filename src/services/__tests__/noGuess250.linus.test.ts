/**
 * Task 250: the app never saves a category guessed from an item's words.
 * 1. suggestReceiptCategory: matched → history (Other kept) → null.
 * 2. buildAnalyticsSummary: no guess, no auto-Other; uncategorised £ stays in
 *    the totals and is listed by name.
 * 3. setCategoryForName: a person's pick is remembered for the name and fills
 *    only items that still have no category.
 * All but the normalised-key lookup and the plain check-off guards fail on dev f1d00f8.
 */
const mockLSM = {
  getCategoryHistoryForItem: jest.fn(),
  saveCategoryHistory: jest.fn(),
  updateCategoryHistory: jest.fn(),
  getItem: jest.fn(),
};
const mockTx = jest.fn();
const mockRef = jest.fn();
const mockBatch = jest.fn();
jest.mock('../LocalStorageManager', () => ({ __esModule: true, get default() { return mockLSM; } }));
jest.mock('@react-native-firebase/database', () => ({
  getDatabase: () => ({}),
  ref: (...a: unknown[]) => mockRef(...a),
  runTransaction: (...a: unknown[]) => mockTx(...a),
}));
jest.mock('../ItemManager', () => ({
  __esModule: true,
  default: { updateItemsBatch: (...a: unknown[]) => mockBatch(...a) },
}));

import CategoryHistoryService from '../CategoryHistoryService';
import { buildAnalyticsSummary, OTHER_CATEGORY } from '../analyticsAggregation';
import { Item, ShoppingList } from '../../models/types';

const rec = (category: string, usageCount = 1) => ({ id: `h-${category}`, category, usageCount, lastUsedAt: 1 });

let n = 0;
const list = (over: Partial<ShoppingList> = {}): ShoppingList => ({
  id: `l${++n}`, name: 'Shop', familyGroupId: 'g', createdBy: 'u', createdAt: Date.UTC(2026, 11, 5),
  status: 'completed', completedAt: Date.UTC(2026, 11, 5), completedBy: 'u', receiptUrl: null, receiptData: null,
  syncStatus: 'synced', isLocked: false, lockedBy: null, lockedByName: null, lockedByRole: null, lockedAt: null,
  budget: null, storeName: 'Tesco', totalAmount: null, merchantName: null, purchaseDate: null, currency: 'GBP', ...over,
} as ShoppingList);
const item = (listId: string, name: string, price: number | null, over: Partial<Item> = {}): Item => ({
  id: `i${++n}`, listId, name, quantity: null, price, checked: true, createdBy: 'u', createdAt: 0, updatedAt: 0,
  syncStatus: 'synced', category: null, ...over,
} as Item);
const summary = (l: ShoppingList, items: Item[]) => buildAnalyticsSummary([l], new Map([[l.id, items]]));

beforeEach(() => {
  jest.clearAllMocks();
  mockLSM.getCategoryHistoryForItem.mockResolvedValue([]);
  mockLSM.saveCategoryHistory.mockResolvedValue(undefined);
  mockLSM.updateCategoryHistory.mockResolvedValue(undefined);
  mockLSM.getItem.mockResolvedValue(null);
  mockTx.mockResolvedValue(undefined);
  mockBatch.mockImplementation(async (u: Array<{ id: string }>) => u.map(x => ({ id: x.id })));
});

describe('1. suggestReceiptCategory: only a chosen category', () => {
  const s = (name: string, matched?: string | null) => CategoryHistoryService.suggestReceiptCategory('fam', name, matched);

  it('a name the words would have placed, with no match and no history, is null', async () => {
    // Each of these was guessed on f1d00f8 (Alcohol, Vegetables, Bakery, Meat, Snacks & Sweets).
    for (const name of ['Old Mout Cider Kiwi & Lime Bottle 500ml', 'Baking Potatoes 2kg', 'Hovis bread',
      'Tesco Frankfurters 8 pack', "Fox's Crunch Creams"]) {
      await expect(s(name)).resolves.toBeNull();
    }
  });

  it("a matched 'Other' is kept, and history is not asked", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 9)]);
    await expect(s('Bananas Loose', 'Other')).resolves.toBe('Other');
    expect(mockLSM.getCategoryHistoryForItem).not.toHaveBeenCalled();
  });

  it("a remembered 'Other' wins over the words", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Other', 1)]);
    await expect(s('Bananas Loose')).resolves.toBe('Other');
  });

  it("the most-used history wins, Other included", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 1), rec('Other', 3)]);
    await expect(s('Bananas Loose')).resolves.toBe('Other');
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 4), rec('Other', 3)]);
    await expect(s('Bananas Loose')).resolves.toBe('Fruit');
  });

  it('history is looked up by the exact normalised name', async () => {
    await s('  MILK 4 Pints ');
    expect(mockLSM.getCategoryHistoryForItem).toHaveBeenCalledWith('fam', 'milk 4 pints');
  });

  it('blank matched category falls through to history; blank name is null without a lookup', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Dairy', 2)]);
    await expect(s('Milk', '   ')).resolves.toBe('Dairy');
    await expect(s('   ', null)).resolves.toBeNull();
    await expect(s('', '')).resolves.toBeNull();
    expect(mockLSM.getCategoryHistoryForItem).toHaveBeenCalledTimes(1);
  });

  it('a failing history store gives null, never a guess or a throw', async () => {
    mockLSM.getCategoryHistoryForItem.mockRejectedValue(new Error('db closed'));
    await expect(s('Hovis bread')).resolves.toBeNull();
  });
});

describe('2. buildAnalyticsSummary: ring shows only chosen categories', () => {
  it('an uncategorised line is not guessed, not Other, and stays in Total spent', () => {
    const l = list({ totalAmount: 5 });
    const r = summary(l, [item(l.id, 'Hovis bread', 2), item(l.id, 'Milk', 3, { category: 'Dairy' })]);
    expect(r.totalSpent).toBe(5);
    expect(r.itemisedTotal).toBe(5);
    expect(r.categoryBreakdown.map(c => c.category)).toEqual(['Dairy']);
    expect(r.categoryBreakdown[0].percentage).toBeCloseTo(100, 6);
    expect(r.uncategorisedTotal).toBeCloseTo(2, 6);
    expect(r.uncategorisedNames).toEqual([{ name: 'Hovis bread', key: 'hovis bread', total: 2, itemIds: [expect.any(String)] }]);
  });

  it("a chosen 'Other' is a normal slice; uncategorised money never joins it", () => {
    const l = list({ totalAmount: 6 });
    const r = summary(l, [item(l.id, 'Xyzzy', 4, { category: OTHER_CATEGORY }), item(l.id, 'Plugh', 2)]);
    expect(r.categoryBreakdown).toEqual([{ category: 'Other', totalSpent: 4, itemCount: 1, percentage: 100 }]);
    expect(r.uncategorisedTotal).toBe(2);
  });

  it('a blank or whitespace category counts as not categorised', () => {
    const l = list({ totalAmount: 3 });
    const r = summary(l, [item(l.id, 'A', 1, { category: '' }), item(l.id, 'B', 2, { category: '  ' })]);
    expect(r.categoryBreakdown).toEqual([]);
    expect(r.uncategorisedTotal).toBe(3);
  });

  it('savings scale applies to uncategorised money too; ring + uncategorised = itemised = paid', () => {
    const l = list({ totalAmount: 8 });
    const r = summary(l, [item(l.id, 'Beef', 6, { category: 'Meat' }), item(l.id, 'Cider', 4)]);
    expect(r.categoryBreakdown[0].totalSpent).toBeCloseTo(4.8, 6);
    expect(r.uncategorisedTotal).toBeCloseTo(3.2, 6);
    expect(r.uncategorisedNames[0].total).toBeCloseTo(3.2, 6);
    expect(r.itemisedTotal).toBeCloseTo(8, 6);
    expect(r.savingsTotal).toBeCloseTo(2, 6);
  });

  it('unitemisedTotal is still only trip money with no lines', () => {
    const l = list({ totalAmount: 10 });
    const r = summary(l, [item(l.id, 'Cider', 4)]);
    expect(r.uncategorisedTotal).toBe(4);
    expect(r.unitemisedTotal).toBe(6);
  });

  it('names group by lowercase/trim key across trips, most-used spelling, sorted by £', () => {
    const a = list({ totalAmount: null });
    const b = list({ totalAmount: null });
    const items = new Map([
      [a.id, [item(a.id, 'Cider', 1), item(a.id, 'Hovis Bread', 5)]],
      [b.id, [item(b.id, ' cider ', 2), item(b.id, 'Cider', 1.5)]],
    ]);
    const r = buildAnalyticsSummary([a, b], items);
    expect(r.uncategorisedNames.map(u => [u.name, u.key, u.total, u.itemIds.length]))
      .toEqual([['Hovis Bread', 'hovis bread', 5, 1], ['Cider', 'cider', 4.5, 3]]);
  });

  it('a £0 trip, unbought and unpriced lines add no uncategorised row', () => {
    const z = list({ totalAmount: 0 });
    const l = list({ totalAmount: null });
    const r = buildAnalyticsSummary([z, l], new Map([
      [z.id, [item(z.id, 'Free', 2)]],
      [l.id, [item(l.id, 'Unbought', 2, { checked: false }), item(l.id, 'Unpriced', null)]],
    ]));
    expect(r.uncategorisedTotal).toBe(0);
    expect(r.uncategorisedNames).toEqual([]);
  });

  it('a nameless line stays in the total but is not listed (it cannot be remembered by name)', () => {
    const l = list({ totalAmount: null });
    const r = summary(l, [item(l.id, '', 2)]);
    expect(r.uncategorisedTotal).toBe(2);
    expect(r.uncategorisedNames).toEqual([]);
  });

  it('names with / . # $ [ ] keep their spelling and key', () => {
    const l = list({ totalAmount: null });
    const r = summary(l, [item(l.id, 'Bread/Rolls #2 [x] $.', 1)]);
    expect(r.uncategorisedNames[0].key).toBe('bread/rolls #2 [x] $.');
  });
});

describe('3. setCategoryForName: a pick is remembered and fills only empty categories', () => {
  const pick = (name: string, category: string, ids: string[]) =>
    CategoryHistoryService.setCategoryForName('fam', name, category, ids);

  it('records history for the name and sets the category on uncategorised items', async () => {
    mockLSM.getItem.mockImplementation(async (id: string) => ({ id, name: 'Cider', category: null }));
    await expect(pick('Cider', 'Alcohol', ['a', 'b'])).resolves.toBe(2);
    expect(mockLSM.saveCategoryHistory).toHaveBeenCalledWith(expect.objectContaining({
      familyGroupId: 'fam', itemNameNormalized: 'cider', category: 'Alcohol', usageCount: 1,
    }));
    expect(mockRef).toHaveBeenCalledWith(expect.anything(), '/familyGroups/fam/categoryHistory/cider/Alcohol');
    expect(mockBatch).toHaveBeenCalledWith([
      { id: 'a', updates: { category: 'Alcohol' } },
      { id: 'b', updates: { category: 'Alcohol' } },
    ]);
  });

  it('never overwrites an item a person already categorised', async () => {
    const store: Record<string, { id: string; category: string | null }> = {
      a: { id: 'a', category: 'Fruit' }, b: { id: 'b', category: null }, c: { id: 'c', category: '' },
    };
    mockLSM.getItem.mockImplementation(async (id: string) => store[id]);
    await expect(pick('Cider', 'Other', ['a', 'b', 'c'])).resolves.toBe(2);
    expect(mockBatch).toHaveBeenCalledWith([
      { id: 'b', updates: { category: 'Other' } },
      { id: 'c', updates: { category: 'Other' } },
    ]);
  });

  it("'Other' is a valid pick and becomes the name's history", async () => {
    mockLSM.getItem.mockResolvedValue(null);
    await expect(pick('Xyzzy', 'Other', [])).resolves.toBe(0);
    expect(mockLSM.saveCategoryHistory).toHaveBeenCalledWith(expect.objectContaining({ category: 'Other' }));
    expect(mockBatch).not.toHaveBeenCalled();
  });

  it('a second pick for a name it already knows adds a use, not a new record', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Alcohol', 2)]);
    await pick('Cider', 'Alcohol', []);
    expect(mockLSM.updateCategoryHistory).toHaveBeenCalledWith('h-Alcohol', expect.objectContaining({ usageCount: 3 }));
    expect(mockLSM.saveCategoryHistory).not.toHaveBeenCalled();
  });

  it('missing ids and duplicate ids: each item is written at most once', async () => {
    mockLSM.getItem.mockImplementation(async (id: string) => (id === 'gone' ? null : { id, category: null }));
    await expect(pick('Cider', 'Alcohol', ['a', 'a', 'gone'])).resolves.toBe(1);
    expect(mockBatch).toHaveBeenCalledWith([{ id: 'a', updates: { category: 'Alcohol' } }]);
  });

  it('a blank name or a category not in the picker throws and writes nothing', async () => {
    mockLSM.getItem.mockResolvedValue({ id: 'a', category: null });
    await expect(pick('  ', 'Alcohol', ['a'])).rejects.toThrow();
    await expect(pick('Cider', 'Booze', ['a'])).rejects.toThrow();
    await expect(pick('Cider', 'Household', ['a'])).rejects.toThrow(); // legacy, not offered
    await expect(pick('Cider', '', ['a'])).rejects.toThrow();
    expect(mockLSM.saveCategoryHistory).not.toHaveBeenCalled();
    expect(mockTx).not.toHaveBeenCalled();
    expect(mockBatch).not.toHaveBeenCalled();
  });

  it('a name with / . # gets a safe Firebase key', async () => {
    await pick('Bread/Rolls.#2', 'Bakery', []);
    expect(mockRef).toHaveBeenCalledWith(expect.anything(), '/familyGroups/fam/categoryHistory/bread_rolls__2/Bakery');
  });

  it('a pick beats an old saved guess with more uses, on the very next receipt (ada #18150)', async () => {
    // A stateful fake history: what the pick writes is what the next lookup reads.
    const store: Array<{ id: string; category: string; usageCount: number; lastUsedAt: number }> = [
      { id: 'g1', category: 'Fruit', usageCount: 2, lastUsedAt: 5 },
    ];
    mockLSM.getCategoryHistoryForItem.mockImplementation(async () => store.map(r => ({ ...r })));
    mockLSM.saveCategoryHistory.mockImplementation(async (r: any) => { store.push({ ...r }); });
    mockLSM.updateCategoryHistory.mockImplementation(async (id: string, u: any) => {
      Object.assign(store.find(r => r.id === id)!, u);
    });
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Fox Mints')).resolves.toBe('Fruit');
    await pick('Fox Mints', 'Snacks & Sweets', []);
    expect(store.find(r => r.category === 'Snacks & Sweets')!.usageCount).toBe(3);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', '  fox MINTS')).resolves.toBe('Snacks & Sweets');
  });

  it('an existing record for the picked category is raised above the others', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Alcohol', 1), rec('Fruit', 5), rec('Other', 3)]);
    await pick('Cider', 'Alcohol', []);
    expect(mockLSM.updateCategoryHistory).toHaveBeenCalledWith('h-Alcohol', expect.objectContaining({ usageCount: 6 }));
  });

  it('Firebase gets the same floor: max(current + 1, others + 1)', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 5)]);
    await pick('Cider', 'Alcohol', []);
    const update = mockTx.mock.calls[0][1] as (c: any) => any;
    expect(update(null).usageCount).toBe(6);
    expect(update({ usageCount: 1, lastUsedAt: 1, createdAt: 1 }).usageCount).toBe(6);
    expect(update({ usageCount: 9, lastUsedAt: 1, createdAt: 1 }).usageCount).toBe(10);
    expect(update({ usageCount: 9, lastUsedAt: 1, createdAt: 1 }).createdAt).toBe(1);
  });

  it('a check-off (recordCategoryUsage with no floor) still adds exactly one use', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 5), rec('Alcohol', 1)]);
    await CategoryHistoryService.recordCategoryUsage('fam', 'Cider', 'Alcohol');
    expect(mockLSM.updateCategoryHistory).toHaveBeenCalledWith('h-Alcohol', expect.objectContaining({ usageCount: 2 }));
    const update = mockTx.mock.calls[0][1] as (c: any) => any;
    expect(update({ usageCount: 1, lastUsedAt: 1, createdAt: 1 }).usageCount).toBe(2);
    expect(update(null).usageCount).toBe(1);
  });

  it('a failing local history store does not throw, and the items are still filled', async () => {
    mockLSM.getCategoryHistoryForItem.mockRejectedValue(new Error('db closed'));
    mockLSM.getItem.mockResolvedValue({ id: 'a', category: null });
    await expect(pick('Cider', 'Alcohol', ['a'])).resolves.toBe(1);
    expect(mockBatch).toHaveBeenCalledWith([{ id: 'a', updates: { category: 'Alcohol' } }]);
  });

  it('after a pick, the next receipt with that name gets it', async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValueOnce([]).mockResolvedValue([rec('Alcohol', 1)]);
    await pick('Cider', 'Alcohol', []);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'CIDER')).resolves.toBe('Alcohol');
  });
});
