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
  child: jest.fn(() => ({})),
  query: jest.fn((r: unknown) => r),
  orderByChild: jest.fn(),
  equalTo: jest.fn(),
  startAt: jest.fn(),
  get: jest.fn(() => mockGetImpl()),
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
  storage.getItem.mockResolvedValue(null);
  storage.getItemsForList.mockResolvedValue([]);
});

describe('ada break tests (task 240 review)', () => {
  it('an item added and then removed during the load is not brought back by the replay', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('gone', item('Milk', 1)));
    // removal: the per-item existence re-read says it is gone
    const removal = mockRemoved[0](snap('gone', item('Milk', 1)));
    d.resolve({ ...snapshotOf({}), exists: () => false });
    await removal; await flush(); await flush();
    expect(savedItemIds()).not.toContain('gone');
  });

  it('a cache-answered snapshot without the price does not win over the newer early payload with it', async () => {
    const d = deferred();
    mockGetImpl = () => d.promise;
    storage.getItem.mockResolvedValue({ id: 'old1', listId: 'L', name: 'Bread', price: null, createdAt: 1, updatedAt: 1, syncStatus: 'synced' } as any);
    storage.getItemsForList.mockResolvedValue([{ id: 'old1', listId: 'L', name: 'Bread', price: null, createdAt: 1, updatedAt: 1, syncStatus: 'synced' } as any]);
    FirebaseSyncListener.startListeningToItems('g', 'L');
    await flush();
    await mockAdded[0](snap('old1', { ...item('Bread', 0.9), updatedAt: 5 }));
    d.resolve(snapshotOf({ old1: item('Bread') }));
    await flush(); await flush(); await flush();
    // every write of old1, in call order across both save paths
    const single = storage.saveItem.mock.calls.map((c, n) => ({ at: storage.saveItem.mock.invocationCallOrder[n], rows: [c[0]] }));
    const batch = storage.saveItemsBatchUpsert.mock.calls.map((c, n) => ({ at: storage.saveItemsBatchUpsert.mock.invocationCallOrder[n], rows: c[0] }));
    const writes = [...single, ...batch].sort((a, b) => a.at - b.at)
      .flatMap(w => w.rows).filter((i: any) => i.id === 'old1');
    expect(writes.at(-1)).toMatchObject({ price: 0.9 });
  });
});
export {};
