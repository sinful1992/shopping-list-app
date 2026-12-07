/**
 * Task 240: an empty answer (no completed trip synced yet, or a read error)
 * must not be cached, or the list shows no predicted prices for 30 minutes
 * even after the trips arrive.
 */
const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => { mockStore.set(k, v); }),
    removeItem: jest.fn(async (k: string) => { mockStore.delete(k); }),
  },
}));
const mockGetAllLists = jest.fn();
const mockGetItemsForLists = jest.fn();
jest.mock('../ShoppingListManager', () => ({ __esModule: true, default: { getAllLists: (...a: unknown[]) => mockGetAllLists(...a) } }));
jest.mock('../LocalStorageManager', () => ({ __esModule: true, default: { getItemsForLists: (...a: unknown[]) => mockGetItemsForLists(...a) } }));

let svc: any;

beforeEach(() => {
  jest.resetModules();
  mockStore.clear();
  mockGetAllLists.mockReset();
  mockGetItemsForLists.mockReset();
  svc = require('../PricePredictionService').default;
});

const flush = () => new Promise(r => setImmediate(r));

it('no completed trips yet: the empty answer is not cached, trips that sync later are used at once', async () => {
  mockGetAllLists.mockResolvedValueOnce([]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({});
  await flush();
  expect(mockStore.size).toBe(0);
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1.2 }]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 1.2 });
});

it('a read error is not cached either', async () => {
  mockGetAllLists.mockRejectedValueOnce(new Error('db locked'));
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({});
  await flush();
  expect(mockStore.size).toBe(0);
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValue([{ name: 'Eggs', price: 2 }]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ eggs: 2 });
});

it('trips with only unpriced items: nothing cached, a later priced trip shows', async () => {
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValueOnce([{ name: 'Milk', price: null }]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({});
  mockGetItemsForLists.mockResolvedValueOnce([{ name: 'Milk', price: 1 }]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 1 });
});

it('a non-empty answer is still cached (one calculation per 30 min)', async () => {
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1 }]);
  await svc.getPredictionsForFamilyGroup('fam');
  await svc.getPredictionsForFamilyGroup('fam');
  expect(mockGetAllLists).toHaveBeenCalledTimes(1);
});
it('invalidate drops the memory and saved copy: the next call recalculates', async () => {
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValueOnce([{ name: 'Milk', price: 1 }]);
  await svc.getPredictionsForFamilyGroup('fam');
  await flush();
  expect(mockStore.size).toBe(1);
  await svc.invalidate('fam');
  expect(mockStore.size).toBe(0);
  mockGetItemsForLists.mockResolvedValueOnce([{ name: 'Milk', price: 3 }]);
  expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 3 });
});

it('invalidate of one family leaves another cached', async () => {
  mockGetAllLists.mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1 }]);
  await svc.getPredictionsForFamilyGroup('a');
  await svc.getPredictionsForFamilyGroup('b');
  await svc.invalidate('a');
  await svc.getPredictionsForFamilyGroup('b');
  expect(mockGetAllLists).toHaveBeenCalledTimes(2);
});
export {};
