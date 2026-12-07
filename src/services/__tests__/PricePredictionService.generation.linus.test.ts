/**
 * Task 241 / linus #17456: a calculation (or saved-copy read) that started
 * before invalidate() must not write its older answer back into the cache.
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

const KEY = '@price_predictions_fam';
let svc: any;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  jest.resetModules();
  mockStore.clear();
  mockGetAllLists.mockReset().mockResolvedValue([{ id: 'l1', status: 'completed' }]);
  mockGetItemsForLists.mockReset();
  svc = require('../PricePredictionService').default;
});

describe('PricePredictionService invalidate generation guard', () => {
  it('a calculation in flight during invalidate is returned but not cached', async () => {
    const old = deferred<unknown[]>();
    mockGetItemsForLists.mockReturnValueOnce(old.promise);
    const first = svc.getPredictionsForFamilyGroup('fam');
    await Promise.resolve();
    await svc.invalidate('fam');
    old.resolve([{ name: 'Milk', price: 1 }]);
    expect(await first).toEqual({ milk: 1 });
    expect(mockStore.has(KEY)).toBe(false);

    mockGetItemsForLists.mockResolvedValueOnce([{ name: 'Milk', price: 2 }]);
    expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 2 });
  });

  it('a saved copy read in flight during invalidate is not adopted', async () => {
    mockStore.set(KEY, JSON.stringify({ predictions: { milk: 9 }, timestamp: Date.now() }));
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    const read = deferred<string | null>();
    AsyncStorage.getItem.mockImplementationOnce(() => read.promise);
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 2 }]);

    const first = svc.getPredictionsForFamilyGroup('fam');
    await svc.invalidate('fam');
    read.resolve(JSON.stringify({ predictions: { milk: 9 }, timestamp: Date.now() }));
    expect(await first).toEqual({ milk: 2 });
    expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 2 });
  });

  it('without invalidate, results still cache as before (one calculation)', async () => {
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1 }]);
    await svc.getPredictionsForFamilyGroup('fam');
    await svc.getPredictionsForFamilyGroup('fam');
    expect(mockGetItemsForLists).toHaveBeenCalledTimes(1);
  });

  it('invalidating one family does not drop another family\'s fresh result', async () => {
    const old = deferred<unknown[]>();
    mockGetItemsForLists.mockReturnValueOnce(old.promise);
    const other = svc.getPredictionsForFamilyGroup('other');
    await Promise.resolve();
    await svc.invalidate('fam');
    old.resolve([{ name: 'Tea', price: 3 }]);
    await other;
    expect(mockStore.has('@price_predictions_other')).toBe(true);
  });
});

describe('calculation started after an invalidate', () => {
  it('is cached (the guard only drops answers older than the invalidate)', async () => {
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 2 }]);
    await svc.invalidate('fam');
    await svc.getPredictionsForFamilyGroup('fam');
    await svc.getPredictionsForFamilyGroup('fam');
    expect(mockGetItemsForLists).toHaveBeenCalledTimes(1);
  });
});

describe('clearAll on sign-out (task 241, ada #17540)', () => {
  beforeEach(() => {
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    AsyncStorage.getAllKeys = jest.fn(async () => [...mockStore.keys()]);
    AsyncStorage.removeMany = jest.fn(async (keys: string[]) => { keys.forEach(k => mockStore.delete(k)); });
  });

  it('drops memory and saved predictions of every family, keeps other keys', async () => {
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1 }]);
    await svc.getPredictionsForFamilyGroup('fam');
    await svc.getPredictionsForFamilyGroup('other');
    mockStore.set('@unrelated', 'x');
    await svc.clearAll();
    expect([...mockStore.keys()]).toEqual(['@unrelated']);
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 5 }]);
    expect(await svc.getPredictionsForFamilyGroup('fam')).toEqual({ milk: 5 });
  });

  it('a calculation in flight at sign-out does not cache the old account\'s answer', async () => {
    const old = deferred<unknown[]>();
    mockGetItemsForLists.mockReturnValueOnce(old.promise);
    const first = svc.getPredictionsForFamilyGroup('fam');
    await Promise.resolve();
    await svc.clearAll();
    old.resolve([{ name: 'Milk', price: 1 }]);
    await first;
    expect(mockStore.has(KEY)).toBe(false);
  });

  it('never throws when storage fails', async () => {
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    AsyncStorage.getAllKeys = jest.fn(async () => { throw new Error('io'); });
    await expect(svc.clearAll()).resolves.toBeUndefined();
  });

  it('is registered as a sign-out reset', async () => {
    mockGetItemsForLists.mockResolvedValue([{ name: 'Milk', price: 1 }]);
    await svc.getPredictionsForFamilyGroup('fam');
    const { runLocalSessionResets } = require('../sessionReset');
    await runLocalSessionResets();
    expect(mockStore.has(KEY)).toBe(false);
  });
});
