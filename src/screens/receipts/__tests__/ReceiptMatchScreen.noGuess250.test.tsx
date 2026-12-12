/**
 * Task 250 through the real CategoryHistoryService: a scanned line that
 * matches no list item keeps only a category the family chose before
 * (Other included), and otherwise none. Never a guess from its words.
 * Fails on dev f1d00f8, which guessed Salad & Herbs for "Fox mints" and
 * passed a chosen Other over for a guess.
 */
import React from 'react';
import { act, create, ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import type { ReceiptData } from '../../../models/types';
import ReceiptMatchScreen from '../ReceiptMatchScreen';

jest.setTimeout(30000);

jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('react-native-svg', () => ({ __esModule: true, default: 'Svg', Polygon: 'Polygon', Line: 'Line' }));
jest.mock('@react-navigation/native', () => {
  const route = { params: { listId: 'list-1', completeOnApply: true } };
  const listeners: Record<string, Array<() => void>> = {};
  const navigation = {
    listeners,
    goBack: jest.fn(() => (listeners.beforeRemove ?? []).slice().forEach(l => l())),
    navigate: jest.fn(),
    setOptions: jest.fn(),
    addListener: jest.fn((event: string, cb: () => void) => {
      (listeners[event] ??= []).push(cb);
      return () => { listeners[event] = listeners[event].filter(l => l !== cb); };
    }),
  };
  return { useRoute: () => route, useNavigation: () => navigation };
});
jest.mock('../../../contexts/AlertContext', () => {
  const alert = { showAlert: jest.fn() };
  return { useAlert: () => alert };
});
jest.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: jest.requireActual('../../../styles/theme').DARK_THEME }),
}));
jest.mock('../../../contexts/UserContext', () => {
  const user = { uid: 'user-1', displayName: 'Tester' };
  return { useUser: () => user };
});
jest.mock('../../../services/ShoppingListManager', () => ({
  __esModule: true,
  default: {
    carriedListName: jest.fn((name: string) => `Fri, 11 Dec 2026 (from ${name})`),
    getListById: jest.fn(),
    deleteList: jest.fn(),
    updateList: jest.fn(),
    completeFromReceipt: jest.fn(),
    createList: jest.fn(),
  },
}));
jest.mock('../../../services/ItemManager', () => ({
  __esModule: true,
  default: {
    getItemsForList: jest.fn(),
    addItemsBatch: jest.fn(async () => []),
    updateItemsBatch: jest.fn(async () => []),
    recordPurchase: jest.fn(),
  },
}));
jest.mock('../../../services/NotificationManager', () => ({
  __esModule: true,
  default: { notifyReceiptScanned: jest.fn(async () => undefined) },
}));
jest.mock('../../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));
jest.mock('../../../services/LocalStorageManager', () => ({
  __esModule: true,
  default: {
    getReceiptAliases: jest.fn(async () => new Map()),
    getCategoryHistoryForItem: jest.fn(async () => []),
    saveReceiptAliases: jest.fn(async () => undefined),
  },
}));

const ShoppingListManager = jest.requireMock('../../../services/ShoppingListManager').default;
const ItemManager = jest.requireMock('../../../services/ItemManager').default;
const navigation = jest.requireMock('@react-navigation/native').useNavigation();
const route = jest.requireMock('@react-navigation/native').useRoute();

const receipt = {
  lineItems: [
    { description: 'Milk 2L', quantity: 1, unitPrice: 1.65, price: 1.65, vatCode: null },
  ],
  discounts: [],
} as unknown as ReceiptData;

const milk = { id: 'item-milk', listId: 'list-1', name: 'Milk 2L', checked: false, price: null, quantity: null, category: 'Dairy' };

/**
 * The list holds `items` when the screen opens; Apply checks off what the
 * receipt matched, so `afterApply` is what the list holds once it has.
 */
async function render(
  items: object[],
  afterApply: object[],
  status: 'active' | 'completed' = 'active',
): Promise<ReactTestRenderer> {
  ShoppingListManager.getListById.mockResolvedValue({
    id: 'list-1', name: 'Weekly shop', familyGroupId: 'fam-1', currency: '£',
    merchantName: 'Tesco', totalAmount: 1.65, receiptData: receipt, status,
    isLocked: true, lockedBy: 'user-1',
  });
  ItemManager.getItemsForList.mockResolvedValueOnce(items).mockResolvedValue(afterApply);
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<ReceiptMatchScreen />);
  });
  return renderer;
}

const textOf = (node: ReactTestInstance): string =>
  node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

function press(renderer: ReactTestRenderer, label: RegExp): Promise<void> {
  const button = renderer.root.findAll(n => typeof n.props.onPress === 'function' && label.test(textOf(n)))[0];
  if (!button) throw new Error(`no button ${label}`);
  return act(async () => { await button.props.onPress(); });
}


const APPLY = /^(Apply|Update|Add|Done|Save|Try again)/;


beforeEach(() => {
  jest.clearAllMocks();
  Object.keys(navigation.listeners).forEach(k => delete navigation.listeners[k]);
  route.params = { listId: 'list-1', completeOnApply: true };
  ShoppingListManager.updateList.mockResolvedValue({});
  ShoppingListManager.completeFromReceipt.mockResolvedValue({});
  ShoppingListManager.createList.mockResolvedValue({ id: 'list-2' });
  ItemManager.updateItemsBatch.mockImplementation(async (updates: Array<{ id: string }>) =>
    updates.map(u => ({ ...milk, ...u, checked: true })));
});

const LocalStorageManager = jest.requireMock('../../../services/LocalStorageManager').default;
const history = (name: string, category: string, usageCount = 1) => ({
  id: `${name}-${category}`, familyGroupId: 'fam-1', itemNameNormalized: name.toLowerCase().trim(),
  category, usageCount, lastUsedAt: 1, createdAt: 1,
});

async function applyOne(description: string, rows: object[]) {
  receipt.lineItems = [{ description, quantity: 1, unitPrice: 1, price: 1, vatCode: null }] as any;
  LocalStorageManager.getCategoryHistoryForItem.mockResolvedValue(rows);
  route.params = { listId: 'list-1', autoAddAll: true };
  ItemManager.addItemsBatch.mockImplementation(async (_l: string, rowsIn: object[]) =>
    rowsIn.map((r, i) => ({ ...r, id: `new-${i}`, listId: 'list-1', checked: true })));
  const renderer = await render([], []);
  await press(renderer, APPLY);
  act(() => renderer.unmount());
  return ItemManager.addItemsBatch.mock.calls[0][1][0] as { name: string; category: string | null };
}

describe('task 250: no category guessed for a scanned line', () => {
  test('no history: saved with no category (old code guessed from the words)', async () => {
    const row = await applyOne('Fox mints', []);
    expect(row).toEqual(expect.objectContaining({ name: 'Fox mints', category: null }));
  });

  test('a word the guesser knows still gets no category without history', async () => {
    const row = await applyOne('Old Mout Cider Kiwi & Lime', []);
    expect(row.category).toBeNull();
  });

  test('history says Other: Other sticks (old code passed it over)', async () => {
    const row = await applyOne('Dog food', [history('Dog food', 'Other', 2)]);
    expect(row.category).toBe('Other');
  });

  test('history with a real category: that category', async () => {
    const row = await applyOne('Fox mints', [history('Fox mints', 'Snacks & Sweets')]);
    expect(row.category).toBe('Snacks & Sweets');
  });

  test('history read fails: no category, and the line is still added', async () => {
    receipt.lineItems = [{ description: 'Fox mints', quantity: 1, unitPrice: 1, price: 1, vatCode: null }] as any;
    LocalStorageManager.getCategoryHistoryForItem.mockRejectedValue(new Error('db'));
    route.params = { listId: 'list-1', autoAddAll: true };
    ItemManager.addItemsBatch.mockImplementation(async (_l: string, rowsIn: object[]) =>
      rowsIn.map((r, i) => ({ ...r, id: `new-${i}`, listId: 'list-1', checked: true })));
    const renderer = await render([], []);
    await press(renderer, APPLY);
    expect(ItemManager.addItemsBatch.mock.calls[0][1][0].category).toBeNull();
    expect(navigation.goBack).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });
});
