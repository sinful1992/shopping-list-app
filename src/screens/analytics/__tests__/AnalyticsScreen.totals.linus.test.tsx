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
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('../../../services/CategoryHistoryService', () => ({ __esModule: true, default: { setCategoryForName: jest.fn() } }));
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
// Categories a person chose (task 250: a line with none is not a slice).
const it_ = (name: string, price: number, category: string) =>
  ({ id: name, listId: 'l1', name, price, checked: true, category } as unknown as Item);
const items = [
  it_("Aunt Bessie's Yorkshire Puddings", 1.75, 'Frozen'), it_('Baking Potatoes 2kg', 1.85, 'Vegetables'),
  it_('Large Beef Roasting Joint', 11.29, 'Meat'),
  it_('Old Mout Cider Kiwi & Lime', 2.5, 'Alcohol'), it_('Old Mout Cider Pineapple & Raspberry', 2.5, 'Alcohol'),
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

// Ada's AVD walk (#18042): 7+ categories folded into the real "Other" and showed
// "Other £57.20" for a month with ~£9 uncategorised.
const summaryWith = (cats: Array<[string, number]>, total: number) => {
  const base = buildAnalyticsSummary([], new Map(), { trendBucket: 'week' });
  return {
    ...base, totalSpent: total, totalTrips: 3, averagePerTrip: total / 3,
    categoryBreakdown: cats.map(([category, totalSpent]) => ({ category, totalSpent, itemCount: 1, percentage: 0 })),
  };
};
async function slicesFor(summary: unknown) {
  AS.getAnalyticsSummary.mockResolvedValue(summary);
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AnalyticsScreen />); });
  await act(async () => { await Promise.resolve(); });
  const slices = mockPie.props.data as Array<{ value: number; text: string }>;
  act(() => r.unmount());
  return slices;
}

// Task 250: the ring holds only chosen categories (a chosen Other included);
// money on uncategorised lines and unitemised trip money is never a slice.
it('more categories than colours: top five, then "Everything else" of the chosen rest only', async () => {
  const slices = await slicesFor(summaryWith([
    ['Snacks & Sweets', 27.51], ['Tea & Coffee', 19.68], ['Meat', 19.51], ['Personal Care', 12.15],
    ['Dairy', 9.62], ['Other', 9.0], ['Cooking & Condiments', 7.5], ['Soft Drinks', 6.5], ['Bakery', 6.2],
  ], 145.68));
  expect(slices.map(s => s.text)).toEqual(['Snacks & Sweets', 'Tea & Coffee', 'Meat', 'Personal Care', 'Dairy', 'Everything else']);
  expect(slices[5].value).toBeCloseTo(9 + 7.5 + 6.5 + 6.2, 5);
  expect(slices.reduce((a, s) => a + s.value, 0)).toBeCloseTo(117.67, 2);
});

it('six or fewer: all shown, a chosen Other is its own slice, no leftover slice', async () => {
  const slices = await slicesFor(summaryWith([
    ['Meat', 10], ['Other', 3], ['Dairy', 5], ['Bakery', 2],
  ], 22));
  expect(slices.map(s => s.text)).toEqual(['Meat', 'Dairy', 'Other', 'Bakery']);
  expect(slices.reduce((a, s) => a + s.value, 0)).toBeCloseTo(20, 5); // the £2 gap is not a slice
});

it('exactly six named and no Other: no extra slice when they add up to the total', async () => {
  const cats: Array<[string, number]> = [['A', 6], ['B', 5], ['C', 4], ['D', 3], ['E', 2], ['F', 1]];
  const slices = await slicesFor(summaryWith(cats, 21));
  expect(slices).toHaveLength(6);
});

it('only "Other" spend: one Other slice equal to the total', async () => {
  const slices = await slicesFor(summaryWith([['Other', 4]], 4));
  expect(slices).toEqual([expect.objectContaining({ text: 'Other', value: 4 })]);
});
