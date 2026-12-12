/**
 * ada's break tests for linus's task 250 services, end to end through a fake
 * local store: summary → pick → summary again.
 */
const store = new Map<string, any>();
const history: any[] = [];
const mockLSM = {
  getItem: jest.fn(async (id: string) => store.get(id) ?? null),
  updateItemsBatch: jest.fn(async (u: Array<{ id: string; updates: any }>) =>
    u.map(x => { const it = { ...store.get(x.id), ...x.updates }; store.set(x.id, it); return it; })),
  getCategoryHistoryForItem: jest.fn(async (_g: string, key: string) => history.filter(h => h.itemNameNormalized === key)),
  saveCategoryHistory: jest.fn(async (r: any) => { history.push(r); }),
  updateCategoryHistory: jest.fn(async (id: string, u: any) => { Object.assign(history.find(h => h.id === id), u); }),
};
jest.mock('../../../services/LocalStorageManager', () => ({ __esModule: true, get default() { return mockLSM; } }));
jest.mock('@react-native-firebase/database', () => ({ getDatabase: () => ({}), ref: () => ({}), runTransaction: jest.fn(async () => undefined) }));
jest.mock('../../../services/SyncEngine', () => ({ __esModule: true, default: { pushChange: jest.fn(async () => undefined) } }));
jest.mock('../../../services/UrgentNotifier', () => ({ __esModule: true, default: {} }));
jest.mock('@react-native-community/netinfo', () => ({ __esModule: true, default: { fetch: jest.fn(), addEventListener: jest.fn() } }));
jest.mock('../../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));

import CategoryHistoryService from '../../../services/CategoryHistoryService';
import { buildAnalyticsSummary } from '../../../services/analyticsAggregation';

const L = { id: 'l1', familyGroupId: 'g', createdAt: Date.UTC(2026, 11, 5), completedAt: Date.UTC(2026, 11, 5),
  status: 'completed', totalAmount: 20, storeName: 'Tesco', currency: 'GBP' } as any;
const put = (id: string, name: string, price: number, category: string | null) =>
  store.set(id, { id, listId: 'l1', name, price, checked: true, category });
const sum = () => buildAnalyticsSummary([L], new Map([['l1', [...store.values()]]])) as any;

beforeEach(() => {
  store.clear(); history.length = 0; jest.clearAllMocks();
  put('a', 'Fox mints', 4, null); put('b', 'FOX MINTS ', 6, null); put('c', 'Beef', 10, 'Meat');
});

test('pick from the summary moves the £ into the ring; Total spent unchanged', async () => {
  const s1 = sum();
  expect(s1.totalSpent).toBeCloseTo(20, 5);
  expect(s1.categoryBreakdown.map((c: any) => c.category)).toEqual(['Meat']);
  expect(s1.uncategorisedTotal).toBeCloseTo(10, 5);
  const e = s1.uncategorisedNames[0];
  expect(e.itemIds.sort()).toEqual(['a', 'b']);
  expect(await CategoryHistoryService.setCategoryForName('g', e.name, 'Other', e.itemIds)).toBe(2);
  const s2 = sum();
  expect(s2.totalSpent).toBeCloseTo(20, 5);
  expect(s2.uncategorisedTotal).toBeCloseTo(0, 5);
  expect(s2.uncategorisedNames).toEqual([]);
  expect(s2.categoryBreakdown.find((c: any) => c.category === 'Other').totalSpent).toBeCloseTo(10, 5);
  const pct = s2.categoryBreakdown.reduce((a: number, c: any) => a + c.percentage, 0);
  expect(pct).toBeCloseTo(100, 1);
});

test('the pick is what the next receipt line with that name gets', async () => {
  await CategoryHistoryService.setCategoryForName('g', 'Fox mints', 'Other', ['a']);
  expect(await CategoryHistoryService.suggestReceiptCategory('g', '  fox MINTS')).toBe('Other');
});

test('an item someone categorised in the meantime is not overwritten', async () => {
  const ids = sum().uncategorisedNames[0].itemIds;
  store.set('a', { ...store.get('a'), category: 'Snacks & Sweets' });
  expect(await CategoryHistoryService.setCategoryForName('g', 'Fox mints', 'Other', ids)).toBe(1);
  expect(store.get('a').category).toBe('Snacks & Sweets');
  expect(store.get('b').category).toBe('Other');
});

test('ids of an already categorised item, an unknown id, duplicates: only the empty one changes', async () => {
  expect(await CategoryHistoryService.setCategoryForName('g', 'Fox mints', 'Fruit', ['c', 'zzz', 'a', 'a'])).toBe(1);
  expect(store.get('c').category).toBe('Meat');
  expect(mockLSM.updateItemsBatch.mock.calls[0][0].map((u: any) => u.id)).toEqual(['a']);
});

test('legacy or junk category, blank name: throws, writes nothing', async () => {
  for (const [name, cat] of [['Fox mints', 'Household'], ['Fox mints', ''], ['Fox mints', 'other'], ['  ', 'Other']]) {
    await expect(CategoryHistoryService.setCategoryForName('g', name, cat, ['a'])).rejects.toThrow();
  }
  expect(history).toEqual([]);
  expect(mockLSM.updateItemsBatch).not.toHaveBeenCalled();
});

test('an old saved guess used more often loses to a single pick (linus 1.56.55)', async () => {
  history.push({ id: 'old', familyGroupId: 'g', itemNameNormalized: 'fox mints', category: 'Salad & Herbs', usageCount: 2, lastUsedAt: 1, createdAt: 1 });
  await CategoryHistoryService.setCategoryForName('g', 'Fox mints', 'Other', ['a']);
  expect(await CategoryHistoryService.suggestReceiptCategory('g', 'Fox mints')).toBe('Other');
  expect(history.find(h => h.category === 'Other').usageCount).toBe(3);
});

test('whitespace-only category on an item counts as empty and is filled', async () => {
  store.set('a', { ...store.get('a'), category: '  ' });
  expect(sum().uncategorisedTotal).toBeCloseTo(10, 5);
  expect(await CategoryHistoryService.setCategoryForName('g', 'Fox mints', 'Other', ['a'])).toBe(1);
});
