/**
 * Task 248 A7 on the screen: the category ring's centre is the same figure as
 * TOTAL SPENT, in pence, and the savings that explain the lines are named.
 * Uses the real aggregation on the Sat 5 Dec fixture (lines £19.89, paid £16.91).
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { buildAnalyticsSummary } from '../../../services/analyticsAggregation';
import type { Item, ShoppingList } from '../../../models/types';
import AnalyticsScreen from '../AnalyticsScreen';

const mockPie: { props: any } = { props: null };
jest.mock('react-native-gifted-charts', () => {
  const R = require('react');
  return {
    LineChart: () => null,
    BarChart: () => null,
    PieChart: (props: any) => { mockPie.props = props; return R.createElement(R.Fragment, null, props.centerLabelComponent?.()); },
  };
});
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('@react-navigation/native', () => ({ useFocusEffect: () => {} }));
const mockUser = { uid: 'u', familyGroupId: 'g' };
jest.mock('../../../contexts/UserContext', () => ({ useUser: () => mockUser }));
jest.mock('../../../contexts/AlertContext', () => { const a = { showAlert: jest.fn() }; return { useAlert: () => a }; });
jest.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: jest.requireActual('../../../styles/theme').DARK_THEME }),
}));
jest.mock('../../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));
jest.mock('../../../services/PriceHistoryService', () => ({
  __esModule: true, default: { getAllTrackedItems: jest.fn(async () => []) },
}));
jest.mock('../../../components/ErrorBoundary', () => ({ __esModule: true, default: ({ children }: any) => children }));
jest.mock('../ItemStoreComparison', () => 'ItemStoreComparison');
jest.mock('../VolatileItemsChart', () => 'VolatileItemsChart');
jest.mock('../SmartSavingsCard', () => 'SmartSavingsCard');
jest.mock('../../../services/AnalyticsService', () => ({ __esModule: true, default: { getAnalyticsSummary: jest.fn() } }));
const AS = jest.requireMock('../../../services/AnalyticsService').default;

const list = { id: 'l1', name: 'Sat', familyGroupId: 'g', createdAt: Date.now(), completedAt: Date.now(), status: 'completed',
  totalAmount: 16.91, storeName: 'Tesco', currency: 'GBP' } as unknown as ShoppingList;
const it_ = (name: string, price: number) => ({ id: name, listId: 'l1', name, price, checked: true, category: null } as unknown as Item);
const items = [
  it_("Aunt Bessie's Yorkshire Puddings", 1.75), it_('Baking Potatoes 2kg', 1.85), it_('Large Beef Roasting Joint', 11.29),
  it_('Old Mout Cider Kiwi & Lime', 2.5), it_('Old Mout Cider Pineapple & Raspberry', 2.5),
];

const flat = (c: unknown): string => Array.isArray(c) ? c.map(flat).join('') : (typeof c === 'string' || typeof c === 'number') ? String(c) : '';
const texts = (r: ReactTestRenderer) => r.root.findAll(n => typeof n.type === 'string' || (n.type as unknown) === 'Text')
  .map(n => flat(n.props.children)).filter(Boolean);

it('ring centre = TOTAL SPENT = £16.91, slices sum to it, savings named, no "Other"', async () => {
  AS.getAnalyticsSummary.mockResolvedValue(buildAnalyticsSummary([list], new Map([['l1', items]]), { trendBucket: 'week' }));
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AnalyticsScreen />); });
  await act(async () => { await Promise.resolve(); });
  const all = texts(r);
  expect(all.filter(t => t === '£16.91').length).toBeGreaterThanOrEqual(2); // centre + TOTAL SPENT
  expect(all).not.toContain('£17');
  expect(all.some(t => t.includes('(£2.98 under the item prices)'))).toBe(true);
  const slices = mockPie.props.data as Array<{ value: number; text: string }>;
  expect(slices.reduce((a, s) => a + s.value, 0)).toBeCloseTo(16.91, 2);
  expect(slices.map(s => s.text)).not.toContain('Other');
  act(() => r.unmount());
});
