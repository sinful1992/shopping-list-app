/**
 * Task 241 (1): after a fresh sign-in predicted prices read £0.00 until each
 * past trip is opened in History, because completed trips' items are never
 * stored locally and PricePredictionService reads only the local DB.
 * ensureCompletedItemsBackfilled pulls them once per family per app start.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import FirebaseSyncListener from '../FirebaseSyncListener';
import LocalStorageManager from '../LocalStorageManager';
import PricePredictionService from '../PricePredictionService';
import CrashReporting from '../CrashReporting';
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
const recordError = CrashReporting.recordError as jest.Mock;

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

describe('ensureCompletedItemsBackfilled (fresh sign-in predictions)', () => {
  it('fetches completed trips with no local items and invalidates predictions once', async () => {
    const r = await ensureCompletedItemsBackfilled(G);
    expect(r).toEqual({ fetched: 2 });
    expect(fetchItems.mock.calls.map(c => c[1]).sort()).toEqual(['trip-1', 'trip-2']);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(G);
  });

  it('skips trips that already have local items', async () => {
    getItems.mockResolvedValue([item('trip-1')]);
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems.mock.calls.map(c => c[1])).toEqual(['trip-2']);
  });

  it('runs once per family per app start: concurrent and later callers share it', async () => {
    const [a, b] = await Promise.all([ensureCompletedItemsBackfilled(G), ensureCompletedItemsBackfilled(G)]);
    const c = await ensureCompletedItemsBackfilled(G);
    expect(a).toEqual({ fetched: 2 });
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(getCompleted).toHaveBeenCalledTimes(1);
    expect(fetchItems).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('after a restart, trips fetched before are not asked again', async () => {
    await ensureCompletedItemsBackfilled(G);
    getItems.mockResolvedValue([item('trip-1'), item('trip-2')]); // upserted by the fetch
    restartApp();
    fetchItems.mockClear();
    const r = await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).not.toHaveBeenCalled();
    expect(r).toEqual({ fetched: 0 });
  });

  it('does not keep a run that found no completed lists (lists still syncing)', async () => {
    getCompleted.mockResolvedValueOnce([]);
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 0 });
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
    expect(getCompleted).toHaveBeenCalledTimes(2);
  });

  it('offline: failed fetches are not marked tried and retry on the next app start', async () => {
    fetchItems.mockRejectedValue(new Error('offline'));
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 0 });
    expect(invalidate).not.toHaveBeenCalled();
    restartApp();
    fetchItems.mockReset().mockImplementation(async (_g: string, id: string) => [item(id)]);
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('a partly failed run fetches what it can and keeps the failed trip retryable', async () => {
    fetchItems.mockImplementation(async (_g: string, id: string) => {
      if (id === 'trip-2') throw new Error('timeout');
      return [item(id)];
    });
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 1 });
    getItems.mockResolvedValue([item('trip-1')]); // upserted by the fetch
    restartApp();
    fetchItems.mockReset().mockImplementation(async (_g: string, id: string) => [item(id)]);
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems.mock.calls.map(c => c[1])).toEqual(['trip-2']);
  });

  it('a trip that resolved empty is not asked again after a restart', async () => {
    fetchItems.mockResolvedValue([]);
    await ensureCompletedItemsBackfilled(G);
    restartApp();
    fetchItems.mockClear();
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).not.toHaveBeenCalled();
  });

  it('a trip that really has no items does not invalidate predictions', async () => {
    fetchItems.mockResolvedValue([]);
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 0 });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('a local DB error resolves to nothing fetched, is reported, and is retried by the next caller', async () => {
    getCompleted.mockRejectedValueOnce(new Error('db locked'));
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 0 });
    expect(recordError).toHaveBeenCalledTimes(1);
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
  });

  it('an invalidate failure still reports the fetched items so screens reload', async () => {
    invalidate.mockRejectedValueOnce(new Error('storage'));
    await expect(ensureCompletedItemsBackfilled(G)).resolves.toEqual({ fetched: 2 });
    expect(recordError).toHaveBeenCalledTimes(1);
  });

  it('families are separate: switching family runs its own backfill', async () => {
    await ensureCompletedItemsBackfilled(G);
    getCompleted.mockResolvedValue([{ id: 'other-trip', status: 'completed', familyGroupId: 'fam-2' }]);
    expect(await ensureCompletedItemsBackfilled('fam-2')).toEqual({ fetched: 1 });
    expect(fetchItems).toHaveBeenLastCalledWith('fam-2', 'other-trip');
  });

  it('a huge history asks Firebase for at most 40 trips per run, newest first', async () => {
    const many = Array.from({ length: 500 }, (_, i) => list(`trip-${i}`));
    getCompleted.mockResolvedValue(many);
    await ensureCompletedItemsBackfilled(G);
    expect(fetchItems).toHaveBeenCalledTimes(40);
    expect(fetchItems.mock.calls[0][1]).toBe('trip-0');
    // Only the newest 200 are even considered for the local items query.
    expect(getItems.mock.calls[0][0]).toHaveLength(200);
  });
});

describe('sign-out (ada #17540)', () => {
  const AS = AsyncStorage as unknown as { getAllKeys: jest.Mock; removeMany: jest.Mock };
  beforeEach(() => {
    AS.getAllKeys = jest.fn(async () => [...store.keys()]);
    AS.removeMany = jest.fn(async (keys: string[]) => { keys.forEach(k => store.delete(k)); });
  });

  it('reset lets the same app session backfill again after sign-out wiped the items', async () => {
    fetchItems.mockResolvedValueOnce([]); // one trip resolved empty → recorded
    await ensureCompletedItemsBackfilled(G);
    await resetItemBackfillState();
    fetchItems.mockReset().mockImplementation(async (_g: string, id: string) => [item(id)]);
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
  });

  it('reset removes v1 and v2 attempted keys and nothing else', async () => {
    store.set('@analytics_item_backfill_v1_fam-1', '["trip-1"]');
    store.set('@analytics_item_backfill_v2_fam-1', '["trip-2"]');
    store.set('@other_key', 'keep');
    await resetItemBackfillState();
    expect([...store.keys()]).toEqual(['@other_key']);
  });

  it('a v1 attempted set (which also held trips with items) is ignored', async () => {
    store.set('@analytics_item_backfill_v1_fam-1', '["trip-1","trip-2"]');
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
  });

  it('without a reset, a trip whose items were wiped is fetched again on the next app start', async () => {
    await ensureCompletedItemsBackfilled(G);
    restartApp();
    fetchItems.mockClear();
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
  });

  it('reset never throws when storage fails', async () => {
    AS.getAllKeys = jest.fn(async () => { throw new Error('io'); });
    await expect(resetItemBackfillState()).resolves.toBeUndefined();
    expect(recordError).toHaveBeenCalled();
  });
});

describe('registered as a sign-out reset', () => {
  it('runLocalSessionResets clears the finished run so the next sign-in backfills again', async () => {
    const { runLocalSessionResets } = jest.requireActual('../sessionReset');
    (AsyncStorage as unknown as { getAllKeys: jest.Mock }).getAllKeys = jest.fn(async () => []);
    await ensureCompletedItemsBackfilled(G);
    await runLocalSessionResets();
    fetchItems.mockClear();
    expect(await ensureCompletedItemsBackfilled(G)).toEqual({ fetched: 2 });
  });
});
