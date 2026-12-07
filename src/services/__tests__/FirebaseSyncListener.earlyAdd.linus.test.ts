/**
 * Task 240: a child_added that arrives while the initial get() is still
 * running used to be dropped for good. Another member's new item (with its
 * price) or new list then stayed missing until the screen was left and opened
 * again. Such events are now held and synced once the initial load is saved.
 */
type Snap = { key: string | null; val: () => any };
const mockAdded: Array<(s: Snap) => unknown> = [];
const mockChanged: Array<(s: Snap) => unknown> = [];
const mockRemoved: Array<(s: Snap) => unknown> = [];
let mockGetImpl: () => Promise<any>;

jest.mock('@react-native-firebase/database', () => ({
  getDatabase: jest.fn(() => ({})),
  ref: jest.fn((_db: unknown, path: string) => ({ path })),
  child: jest.fn(() => ({ isChild: true })),
  query: jest.fn((r: unknown) => r),
  orderByChild: jest.fn(),
  equalTo: jest.fn(),
  startAt: jest.fn(),
  // get(child(...)) is the removal check: the item is gone on the server.
  get: jest.fn((r: { isChild?: boolean }) => (r && r.isChild ? Promise.resolve({ exists: () => false }) : mockGetImpl())),
  onChildAdded: jest.fn((_q: unknown, cb: (s: Snap) => unknown) => { mockAdded.push(cb); return () => {}; }),
  onChildChanged: jest.fn((_q: unknown, cb: (s: Snap) => unknown) => { mockChanged.push(cb); return () => {}; }),
  onChildRemoved: jest.fn((_q: unknown, cb: (s: Snap) => unknown) => { mockRemoved.push(cb); return () => {}; }),
}));
jest.mock('../LocalStorageManager', () => ({
  __esModule: true,
  default: {
    getItemsForList: jest.fn(() => Promise.resolve([])),
    getItem: jest.fn(() => Promise.resolve(null)),
    saveItem: jest.fn(() => Promise.resolve()),
    saveItemsBatchUpsert: jest.fn(() => Promise.resolve()),
    markItemsSyncedIfBlank: jest.fn(() => Promise.resolve()),
    deleteItemsBatch: jest.fn(() => Promise.resolve()),
    deleteItem: jest.fn(() => Promise.resolve()),
    updateList: jest.fn(() => Promise.resolve()),
    getList: jest.fn(() => Promise.resolve(null)),
    saveList: jest.fn(() => Promise.resolve()),
    saveListsBatch: jest.fn(() => Promise.resolve()),
  },
}));
jest.mock('../CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));

import FirebaseSyncListener from '../FirebaseSyncListener';
import LocalStorageManager from '../LocalStorageManager';

const storage = LocalStorageManager as jest.Mocked<typeof LocalStorageManager>;

function deferred() {
  let resolve!: (v: any) => void;
  let reject!: (e: any) => void;
  const promise = new Promise<any>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const snapshotOf = (rows: Record<string, any>) => ({
  forEach: (fn: (s: Snap) => unknown) => {
    for (const [key, v] of Object.entries(rows)) fn({ key, val: () => v });
    return false;
  },
});
const snap = (key: string, v: any): Snap => ({ key, val: () => v });
const flush = () => new Promise(r => setTimeout(r, 0));
const item = (name: string, price: number | null = null) => ({ listId: 'L', name, price, createdAt: 1, updatedAt: 1 });
const savedItemIds = () => storage.saveItem.mock.calls.map(c => c[0].id);

beforeEach(() => {
  FirebaseSyncListener.stopAllListeners();
  jest.clearAllMocks();
  mockAdded.length = 0;
  mockChanged.length = 0;
  mockRemoved.length = 0;
});

describe('items listener: child_added during the initial load', () => {
  it('an item added while get() runs and missing from its snapshot is saved, with its price', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', 1.25)));
    d.resolve(snapshotOf({ old1: item('Bread') }));
    await flush(); await flush();
    expect(savedItemIds()).toEqual(['new1']);
    expect(storage.saveItem.mock.calls[0][0]).toMatchObject({ name: 'Milk', price: 1.25 });
  });

  it('an early event for an item that is in the snapshot is not saved twice', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('old1', item('Bread')));
    d.resolve(snapshotOf({ old1: item('Bread') }));
    await flush(); await flush();
    expect(storage.saveItem).not.toHaveBeenCalled();
    expect(storage.saveItemsBatchUpsert).toHaveBeenCalledTimes(1);
  });

  it('the latest payload of a key wins when it is added and then changed during the load', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', null)));
    await mockChanged[0](snap('new1', { ...item('Milk', 2.5), updatedAt: 2 }));
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    const last = storage.saveItem.mock.calls[storage.saveItem.mock.calls.length - 1][0];
    expect(last).toMatchObject({ id: 'new1', price: 2.5 });
  });

  it('held items are still synced when the initial get() fails', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', 1)));
    d.reject(new Error('offline'));
    await flush(); await flush();
    expect(savedItemIds()).toEqual(['new1']);
  });

  it('nothing held is written after the list is closed before the load ends', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    const release = FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', 1)));
    release();
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    expect(storage.saveItem).not.toHaveBeenCalled();
  });

  it('nothing held is written after sign-out (stopAllListeners) during the load', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', 1)));
    FirebaseSyncListener.stopAllListeners();
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    expect(storage.saveItem).not.toHaveBeenCalled();
  });

  it('a local synced item that is in an early event but not in a stale snapshot is not deleted', async () => {
    const local = { id: 'new1', listId: 'L', name: 'Milk', price: 1, syncStatus: 'synced', updatedAt: 1 } as any;
    storage.getItemsForList.mockResolvedValue([local]);
    storage.getItem.mockResolvedValue(local);
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('new1', item('Milk', 1)));
    d.resolve(snapshotOf({}));
    await flush(); await flush(); await flush();
    expect(storage.deleteItemsBatch).not.toHaveBeenCalled();
  });

  it('an item added and removed while get() runs does not come back (ada #17447)', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('gone', item('Milk', 1)));
    await mockRemoved[0](snap('gone', item('Milk', 1)));
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    expect(storage.saveItem).not.toHaveBeenCalled();
  });

  it('a held payload newer than a stale snapshot copy wins (price arrives) (ada #17447)', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('i1', { ...item('Milk', 0.9), updatedAt: 5 }));
    d.resolve(snapshotOf({ i1: { ...item('Milk', null), updatedAt: 3 } }));
    await flush(); await flush();
    expect(storage.saveItem.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ id: 'i1', price: 0.9 })]);
  });

  it('a held payload older than or equal to the snapshot copy is not replayed', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('i1', { ...item('Milk', null), updatedAt: 3 }));
    d.resolve(snapshotOf({ i1: { ...item('Milk', 0.9), updatedAt: 5 } }));
    await flush(); await flush();
    expect(storage.saveItem).not.toHaveBeenCalled();
  });

  it('after the load, child_added still syncs at once', async () => {
    mockGetImpl = () => Promise.resolve(snapshotOf({}));
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush(); await flush();
    await mockAdded[0](snap('later', item('Eggs', 3)));
    expect(savedItemIds()).toEqual(['later']);
  });
});

describe('lists listener: child_added during the initial load', () => {
  const list = (name: string) => ({ name, createdBy: 'u', createdAt: 1, updatedAt: 1, status: 'active' });

  it('a list created while get() runs and missing from its snapshot is saved', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToLists('g');
    await mockAdded[0](snap('newList', list('Tesco')));
    d.resolve(snapshotOf({ oldList: list('Aldi') }));
    await flush(); await flush();
    expect(storage.saveList).toHaveBeenCalledTimes(1);
    expect(storage.saveList.mock.calls[0][0]).toMatchObject({ id: 'newList', name: 'Tesco' });
  });

  it('an early event for a list in the snapshot is not saved again', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToLists('g');
    await mockAdded[0](snap('oldList', list('Aldi')));
    d.resolve(snapshotOf({ oldList: list('Aldi') }));
    await flush(); await flush();
    expect(storage.saveList).not.toHaveBeenCalled();
    expect(storage.saveListsBatch).toHaveBeenCalledTimes(1);
  });

  it('a list made and deleted while get() runs does not come back (ada #17447)', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToLists('g');
    await mockAdded[0](snap('gone', list('Tesco')));
    await mockRemoved[0](snap('gone', list('Tesco')));
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    expect(storage.saveList).not.toHaveBeenCalled();
  });

  it('held lists are still synced when the initial get() fails', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToLists('g');
    await mockAdded[0](snap('newList', list('Tesco')));
    d.reject(new Error('offline'));
    await flush(); await flush();
    expect(storage.saveList).toHaveBeenCalledTimes(1);
  });

  it('nothing held is written after sign-out during the load', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToLists('g');
    await mockAdded[0](snap('newList', list('Tesco')));
    FirebaseSyncListener.stopAllListeners();
    d.resolve(snapshotOf({}));
    await flush(); await flush();
    expect(storage.saveList).not.toHaveBeenCalled();
  });
});
