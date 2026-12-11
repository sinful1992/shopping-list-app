/**
 * Task 248 A8: a receipt trip stores currency "GBP" (the OCR's ISO code), and
 * the History row printed it as "GBP5.50". Every amount shows as £ now.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import type { ShoppingList } from '../../../models/types';
import HistoryScreen from '../HistoryScreen';

const mockNav = { navigate: jest.fn() };
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNav,
  useFocusEffect: () => {},
}));
// One object for every render: the screen reloads whenever `user` changes identity.
const mockUser = { uid: 'u1', familyGroupId: 'fam-1' };
jest.mock('../../../contexts/UserContext', () => ({ useUser: () => mockUser }));
jest.mock('../../../contexts/AlertContext', () => { const a = { showAlert: jest.fn() }; return { useAlert: () => a }; });
jest.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: jest.requireActual('../../../styles/theme').DARK_THEME }),
}));
jest.mock('../../../components/FilterModal', () => 'FilterModal');
jest.mock('../../../components/SortDropdown', () => 'SortDropdown');
jest.mock('../../../services/ShoppingListManager', () => ({ __esModule: true, default: { updateList: jest.fn(async () => ({})) } }));
jest.mock('../../../services/LocalStorageManager', () => ({ __esModule: true, default: { getItemsForLists: jest.fn(async () => []) } }));
jest.mock('../../../services/HistoryTracker', () => ({
  __esModule: true,
  default: {
    getCompletedLists: jest.fn(), autoArchiveOldLists: jest.fn(async () => 0),
    searchLists: jest.fn(), getArchivedLists: jest.fn(async () => []), getNonArchivedLists: jest.fn(),
  },
}));
const HT = jest.requireMock('../../../services/HistoryTracker').default;

const trip = (over: Partial<ShoppingList>): ShoppingList => ({
  id: 'l1', name: 'Sat 5 Dec', familyGroupId: 'fam-1', status: 'completed', completedAt: 1_765_000_000_000,
  createdAt: 1_765_000_000_000, receiptData: null, receiptUrl: null, totalAmount: 5.5, storeName: 'Tesco', ...over,
} as ShoppingList);

const flat = (c: unknown): string => Array.isArray(c) ? c.map(flat).join('') : (typeof c === 'string' || typeof c === 'number') ? String(c) : '';
const allText = (r: ReactTestRenderer) => r.root.findAll(n => typeof n.type === 'string' || (n.type as unknown) === 'Text')
  .map(n => flat(n.props.children)).join('|');

async function renderWith(lists: ShoppingList[]) {
  HT.getCompletedLists.mockResolvedValue(lists);
  HT.getNonArchivedLists.mockResolvedValue(lists);
  HT.searchLists.mockResolvedValue(lists);
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<HistoryScreen />); });
  await act(async () => { await Promise.resolve(); });
  const text = allText(r);
  act(() => r.unmount());
  return text;
}

describe('HistoryScreen money (task 248 A8)', () => {
  it('shows a GBP-currency receipt trip as £, not "GBP"', async () => {
    const text = await renderWith([trip({ currency: 'GBP' } as Partial<ShoppingList>)]);
    expect(text).toContain('£5.50');
    expect(text).not.toMatch(/GBP/);
  });

  it('shows a trip with no currency as £ too', async () => {
    const text = await renderWith([trip({ id: 'l2', totalAmount: 12 })]);
    expect(text).toContain('£12.00');
  });

  it('still says "No total" when there is none', async () => {
    const text = await renderWith([trip({ id: 'l3', totalAmount: null } as Partial<ShoppingList>)]);
    expect(text).toContain('No total');
  });
});
