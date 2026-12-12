/**
 * Task 250 on the Analytics screen: "£X not categorised · tap to set" under
 * the ring opens the picker one name at a time; a pick calls
 * setCategoryForName with that name's item ids and reloads; Skip, Done and
 * the backdrop write nothing. The ring has no auto "Other" slice.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { buildAnalyticsSummary } from '../../../services/analyticsAggregation';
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
// The sheet's SafeAreaProvider renders nothing until it measures, which a
// test renderer never does; the sheet's own layout is not under test here.
jest.mock('../../../components/ModalBottomSheet', () => ({
  __esModule: true,
  default: ({ visible, children }: any) => (visible ? children : null),
}));
jest.mock('../../../services/CategoryHistoryService', () => ({ __esModule: true, default: { setCategoryForName: jest.fn(async () => 1) } }));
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

const CHS = jest.requireMock('../../../services/CategoryHistoryService').default;

const flat = (c: unknown): string => Array.isArray(c) ? c.map(flat).join('') : (typeof c === 'string' || typeof c === 'number') ? String(c) : '';
const textOf = (n: any): string => (n.children ?? []).map((c: any) => (typeof c === 'string' ? c : textOf(c))).join('');
const texts = (r: ReactTestRenderer) => r.root.findAll(n => typeof n.type === 'string' || (n.type as unknown) === 'Text')
  .map(n => flat(n.props.children)).filter(Boolean);

const names = [
  { name: 'Fox mints', key: 'fox mints', total: 7.5, itemIds: ['i1', 'i2'] },
  { name: 'Dog food', key: 'dog food', total: 5.5, itemIds: ['i3'] },
];
const summary = (extra: object, cats: Array<[string, number]> = [['Meat', 10]], total = 23) => {
  const base = buildAnalyticsSummary([], new Map(), { trendBucket: 'week' });
  return {
    ...base, totalSpent: total, totalTrips: 1, averagePerTrip: total,
    categoryBreakdown: cats.map(([category, totalSpent]) => ({ category, totalSpent, itemCount: 1, percentage: 0 })),
    uncategorisedTotal: 13, uncategorisedNames: names,
    ...extra,
  };
};

async function mount(s: unknown) {
  AS.getAnalyticsSummary.mockResolvedValue(s);
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AnalyticsScreen />); });
  await act(async () => { await Promise.resolve(); });
  return r;
}
const pressable = (r: ReactTestRenderer, label: RegExp) =>
  r.root.findAll(n => typeof n.props.onPress === 'function' && label.test(textOf(n)))[0];
async function press(r: ReactTestRenderer, label: RegExp) {
  const b = pressable(r, label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => { await b.props.onPress(); });
}
const sheetOpen = (r: ReactTestRenderer) => texts(r).some(t => /not categorised$/.test(t) && /of \d+/.test(t));

beforeEach(() => { jest.clearAllMocks(); CHS.setCategoryForName.mockResolvedValue(1); });

it('shows the line under the ring; ring has only chosen categories; centre is Total spent', async () => {
  const r = await mount(summary({}));
  const all = texts(r);
  expect(all).toContain('£13.00 not categorised · tap to set');
  expect((mockPie.props.data as any[]).map(s => s.text)).toEqual(['Meat']);
  expect(all.filter(t => t === '£23.00').length).toBeGreaterThanOrEqual(2);
  act(() => r.unmount());
});

it('under a penny: no line', async () => {
  const r = await mount(summary({ uncategorisedTotal: 0.004 }));
  expect(texts(r).some(t => t.includes('not categorised'))).toBe(false);
  act(() => r.unmount());
});

it('old summary without the new fields: no line, no crash', async () => {
  const s: any = summary({});
  delete s.uncategorisedTotal; delete s.uncategorisedNames;
  const r = await mount(s);
  expect(texts(r).some(t => t.includes('not categorised'))).toBe(false);
  act(() => r.unmount());
});

it('money but no names (only unitemised): the line shows, nothing to tap', async () => {
  const r = await mount(summary({ uncategorisedNames: [] }));
  expect(texts(r)).toContain('£13.00 not categorised');
  expect(pressable(r, /tap to set/)).toBeUndefined();
  act(() => r.unmount());
});

it('tap opens the first name; a pick calls setCategoryForName with its ids, then the next name', async () => {
  const r = await mount(summary({}));
  await press(r, /tap to set/);
  expect(texts(r)).toContain('1 of 2 not categorised');
  expect(texts(r)).toContain('Fox mints');
  await press(r, /^📦Other$/);
  expect(CHS.setCategoryForName).toHaveBeenCalledWith('g', 'Fox mints', 'Other', ['i1', 'i2']);
  expect(texts(r)).toContain('2 of 2 not categorised');
  expect(texts(r)).toContain('Dog food');
  act(() => r.unmount());
});

it('the last pick closes the sheet and reloads the summary', async () => {
  const r = await mount(summary({ uncategorisedNames: [names[1]] }));
  const loads = AS.getAnalyticsSummary.mock.calls.length;
  await press(r, /tap to set/);
  await press(r, /^📦Other$/);
  await act(async () => { await Promise.resolve(); });
  expect(CHS.setCategoryForName).toHaveBeenCalledTimes(1);
  expect(AS.getAnalyticsSummary.mock.calls.length).toBe(loads + 1);
  expect(sheetOpen(r)).toBe(false);
  act(() => r.unmount());
});

it('Skip and Done write nothing and do not reload', async () => {
  const r = await mount(summary({}));
  const loads = AS.getAnalyticsSummary.mock.calls.length;
  await press(r, /tap to set/);
  await press(r, /^Skip$/);
  expect(texts(r)).toContain('Dog food');
  await press(r, /^Done$/);
  expect(CHS.setCategoryForName).not.toHaveBeenCalled();
  expect(AS.getAnalyticsSummary.mock.calls.length).toBe(loads);
  expect(sheetOpen(r)).toBe(false);
  act(() => r.unmount());
});

it('a failed save keeps the sheet on that name and says so', async () => {
  CHS.setCategoryForName.mockRejectedValueOnce(new Error('offline'));
  const r = await mount(summary({}));
  await press(r, /tap to set/);
  await press(r, /^📦Other$/);
  expect(texts(r)).toContain('offline');
  expect(texts(r)).toContain('1 of 2 not categorised');
  act(() => r.unmount());
});

it('a pick then Done reloads once', async () => {
  const r = await mount(summary({}));
  const loads = AS.getAnalyticsSummary.mock.calls.length;
  await press(r, /tap to set/);
  await press(r, /^📦Other$/);
  await press(r, /^Done$/);
  await act(async () => { await Promise.resolve(); });
  expect(AS.getAnalyticsSummary.mock.calls.length).toBe(loads + 1);
  act(() => r.unmount());
});

it('real aggregation, Sat 5 Dec with no chosen categories: no ring slices, the whole £16.91 is the line', async () => {
  const list = { id: 'l1', name: 'Sat', familyGroupId: 'g', createdAt: Date.now(), completedAt: Date.now(), status: 'completed',
    totalAmount: 16.91, storeName: 'Tesco', currency: 'GBP' } as any;
  const it_ = (name: string, price: number) => ({ id: name, listId: 'l1', name, price, checked: true, category: null } as any);
  const items = [it_("Aunt Bessie's Yorkshire Puddings", 1.75), it_('Baking Potatoes 2kg', 1.85), it_('Large Beef Roasting Joint', 11.29),
    it_('Old Mout Cider Kiwi & Lime', 2.5), it_('Old Mout Cider Pineapple & Raspberry', 2.5)];
  mockPie.props = null;
  const r = await mount(buildAnalyticsSummary([list], new Map([['l1', items]]), { trendBucket: 'week' }));
  const all = texts(r);
  expect(all).toContain('£16.91');
  expect(all).toContain('No category data available');
  expect(all).toContain('£16.91 not categorised · tap to set');
  expect(mockPie.props).toBeNull();
  await press(r, /tap to set/);
  expect(texts(r)).toContain('1 of 5 not categorised');
  act(() => r.unmount());
});

it('two taps in the same frame write one pick (linus #18152)', async () => {
  let release!: () => void;
  CHS.setCategoryForName.mockImplementationOnce(() => new Promise<number>(res => { release = () => res(1); }));
  const r = await mount(summary({}));
  await press(r, /tap to set/);
  const other = pressable(r, /^📦Other$/);
  const fruit = pressable(r, /Fruit$/);
  await act(async () => { other.props.onPress(); fruit.props.onPress(); pressable(r, /^Skip$/).props.onPress(); });
  await act(async () => { release(); await Promise.resolve(); });
  expect(CHS.setCategoryForName).toHaveBeenCalledTimes(1);
  expect(CHS.setCategoryForName).toHaveBeenCalledWith('g', 'Fox mints', 'Other', ['i1', 'i2']);
  expect(texts(r)).toContain('2 of 2 not categorised');
  act(() => r.unmount());
});
