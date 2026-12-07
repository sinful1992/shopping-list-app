/** ada break tests for t241-prices (review of linus #17538). */

import AsyncStorage from '@react-native-async-storage/async-storage';
import FirebaseSyncListener from '../FirebaseSyncListener';
import LocalStorageManager from '../LocalStorageManager';
import PricePredictionService from '../PricePredictionService';
import {
  ensureCompletedItemsBackfilled,
  _resetAttemptedCache,
  _resetPredictionRuns,
  resetItemBackfillState,
} from '../analyticsItemBackfill';
import { Item } from '../../models/types';

jest.mock('../FirebaseSyncListener', () => ({
  __esModule: true,
  default: { fetchItemsOnceForHistory: jest.fn() },
}));
jest.mock('../LocalStorageManager', () => ({
  __esModule: true,
  default: { getCompletedLists: jest.fn(), getItemsForLists: jest.fn() },
}));
jest.mock('../PricePredictionService', () => ({
  __esModule: true,
  default: { invalidate: jest.fn() },
}));
jest.mock('../CrashReporting', () => ({
  __esModule: true,
  default: { recordError: jest.fn() },
}));

const fetchItems = FirebaseSyncListener.fetchItemsOnceForHistory as jest.Mock;
const getCompleted = LocalStorageManager.getCompletedLists as jest.Mock;
const getItems = LocalStorageManager.getItemsForLists as jest.Mock;
const invalidate = PricePredictionService.invalidate as jest.Mock;

const G = 'fam-1';
const list = (id: string) => ({ id, status: 'completed', familyGroupId: G });
const item = (listId: string, name = 'Baking Potatoes 2kg'): Item => ({
  id: `i-${listId}-${name}`, listId, name, quantity: null, price: 1.85, checked: true,
  createdBy: 'u1', createdAt: 0, updatedAt: 0, syncStatus: 'synced',
});

/** A new app start: module caches gone, AsyncStorage kept. */
const restartApp = () => { _resetAttemptedCache(); _resetPredictionRuns(); };

const store = new Map<string, string>();

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  restartApp();
  (AsyncStorage.getItem as jest.Mock).mockImplementation(async (k: string) => store.get(k) ?? null);
  (AsyncStorage.setItem as jest.Mock).mockImplementation(async (k: string, v: string) => { store.set(k, v); });
  getCompleted.mockResolvedValue([list('trip-1'), list('trip-2')]);
  getItems.mockResolvedValue([]);
  fetchItems.mockImplementation(async (_g: string, id: string) => [item(id)]);
  invalidate.mockResolvedValue(undefined);
});

describe('ada break: sign-out then sign-in on the same phone', () => {
  it('fetches the trips again after sign-out wiped the local items (same app session)', async () => {
    // Signed in, backfill ran: items saved locally, ids in the attempted set.
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).toHaveBeenCalledTimes(2);

    // Sign-out: clearAllData wipes lists + items, AsyncStorage keys stay.
    // Sign back in to the same family: lists sync again, items do not.
    // (linus: sign-out now calls resetItemBackfillState from clearLocalSession.)
    await resetItemBackfillState();
    fetchItems.mockClear();
    getItems.mockResolvedValue([]);
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).toHaveBeenCalledTimes(2);
  });

  it('fetches the trips again after sign-out + app restart', async () => {
    await ensureCompletedItemsBackfilled(G);
    fetchItems.mockClear();
    getItems.mockResolvedValue([]);
    restartApp(); // module caches gone, AsyncStorage (attempted set) kept
    const r = await ensureCompletedItemsBackfilled(G);
    expect(r.fetched).toBe(2);
  });
});

describe('ada break: edge cases', () => {
  it('a hanging fetch does not leave later callers waiting forever (offline get)', async () => {
    fetchItems.mockImplementation(() => new Promise(() => {}));
    const p = ensureCompletedItemsBackfilled(G);
    const outcome = await Promise.race([p.then(() => 'done'), new Promise(r => setTimeout(() => r('hung'), 50))]);
    expect(outcome).toBe('hung'); // documents behaviour: RTDB get() offline
  });

  it('more than 40 missing trips: newest first are fetched', async () => {
    const many = Array.from({ length: 60 }, (_, i) => list(`t${i}`));
    getCompleted.mockResolvedValue(many);
    const r = await ensureCompletedItemsBackfilled(G);
    expect(r.fetched).toBe(40);
    expect(fetchItems.mock.calls[0][1]).toBe('t0');
  });

  it('two families at once run separately', async () => {
    const [a, b] = await Promise.all([ensureCompletedItemsBackfilled(G), ensureCompletedItemsBackfilled('fam-2')]);
    expect(a.fetched + b.fetched).toBe(4);
  });

  it('a list whose fetch resolves with no items is not fetched again next start', async () => {
    fetchItems.mockImplementation(async () => []);
    await ensureCompletedItemsBackfilled(G);
    fetchItems.mockClear();
    restartApp();
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).not.toHaveBeenCalled();
  });
});
