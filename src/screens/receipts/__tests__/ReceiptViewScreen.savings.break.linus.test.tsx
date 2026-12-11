/**
 * Task 248 A6: Receipt Details listed each line at its full price and the
 * paid total, but none of the savings in between, so a Tesco trip showed
 * lines of £38.88 against a total of £16.91. Savings now show under their
 * line (or in a Savings block), in £, so lines + savings = total.
 */
import React from 'react';
import { Image, Text } from 'react-native';
import { act, create, ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import type { ReceiptData } from '../../../models/types';
import ReceiptViewScreen from '../ReceiptViewScreen';

jest.setTimeout(30000);

jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('react-native-svg', () => ({ __esModule: true, default: 'Svg', Polygon: 'Polygon', Line: 'Line' }));
jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    useRoute: () => ({ params: { listId: 'list-1' } }),
    useNavigation: () => ({ goBack: jest.fn(), navigate: jest.fn(), setOptions: jest.fn() }),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock('../../../contexts/AlertContext', () => {
  const alert = { showAlert: jest.fn() };
  return { useAlert: () => alert };
});
jest.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: jest.requireActual('../../../styles/theme').DARK_THEME }),
}));
jest.mock('../../../contexts/AdMobContext', () => ({
  useAdMob: () => ({ shouldShowAds: false, showRewarded: jest.fn() }),
}));
jest.mock('../../../contexts/RevenueCatContext', () => ({ useRevenueCat: () => ({ tier: 'premium' }) }));
jest.mock('../../../services/ReceiptOCRService', () => ({ __esModule: true, default: {} }));
jest.mock('../../../services/ShoppingListManager', () => ({ __esModule: true, default: {} }));
jest.mock('../../../services/ImageStorageManager', () => ({
  __esModule: true,
  default: { pendingCapture: jest.fn(async () => null), getReceiptDownloadUrl: jest.fn(async () => null) },
}));
jest.mock('../../../services/LocalStorageManager', () => ({
  __esModule: true,
  default: { getList: jest.fn(), getReceiptData: jest.fn() },
}));

const LocalStorageManager = jest.requireMock('../../../services/LocalStorageManager').default;

const line = (description: string, price: number) =>
  ({ description, quantity: 1, unitPrice: price, price, vatCode: null });

async function render(receipt: Partial<ReceiptData>, total: number, currency = 'GBP', receiptUrl: string | null = null): Promise<ReactTestRenderer> {
  LocalStorageManager.getList.mockResolvedValue({
    id: 'list-1', name: 'Tesco', receiptUrl, currency,
    merchantName: 'Tesco', purchaseDate: '05/12/2026', totalAmount: total,
  });
  LocalStorageManager.getReceiptData.mockResolvedValue({ discounts: [], ...receipt });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<ReceiptViewScreen />); });
  return renderer;
}

const textOf = (node: ReactTestInstance): string =>
  node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const allText = (r: ReactTestRenderer) => r.root.findAll(n => n.type === Text).map(textOf);
const byTestId = (r: ReactTestRenderer, id: string) =>
  r.root.findAll(n => n.props.testID === id && typeof n.type !== 'string' && n.type !== Text);

// linus review break tests (task 248 A6)
const money = (s: string) => { const m = s.match(/(-?)£(\d+\.\d\d)$/); return m ? (m[1] ? -1 : 1) * Number(m[2]) : null; };
const linesPlusSavings = (r: ReactTestRenderer) => {
  const priceTexts = r.root.findAll(n => n.type === Text).map(textOf).filter(t => /^-?£\d+\.\d\d$/.test(t));
  return priceTexts;
};

test('Sat 5 Dec shape: lines + savings = paid total', async () => {
  const r = await render({
    lineItems: [line('Yorkshire Puddings', 1.75), line('Baking Potatoes', 1.85), line('Beef Joint', 11.29),
      line('Cider Kiwi', 2.5), line('Cider Pineapple', 2.5)],
    discounts: [{ description: 'Clubcard Price', amount: -2.98, type: 'loyalty', lineIndex: 2 }],
  }, 16.91);
  const amounts = linesPlusSavings(r).map(t => money(t)!);
  const total = amounts.pop()!;           // TOTAL is last
  expect(total).toBeCloseTo(16.91, 2);
  expect(amounts.reduce((a, b) => a + b, 0)).toBeCloseTo(16.91, 2);
});

test('a saving stored positive (+0.75) still shows as money off', async () => {
  const r = await render({
    lineItems: [line('Milk', 1.65)],
    discounts: [{ description: 'Clubcard Price', amount: 0.75, type: 'loyalty', lineIndex: 0 }],
  }, 0.9);
  expect(textOf(byTestId(r, 'receipt-line-saving-0-0')[0])).toBe('Clubcard Price-£0.75');
});

test('only a totalDiscount (no per-line savings) still makes the receipt add up', async () => {
  const r = await render({
    lineItems: [line('Milk', 1.65), line('Bread', 1.2)], discounts: [], totalDiscount: -0.85,
  } as any, 2.0);
  const amounts = linesPlusSavings(r).map(t => money(t)!);
  const total = amounts.pop()!;
  expect(amounts.reduce((a, b) => a + b, 0)).toBeCloseTo(total, 2);
});

test('two savings on one line, and a float/negative/NaN lineIndex', async () => {
  const r = await render({
    lineItems: [line('Milk', 3), line('Bread', 2)],
    discounts: [
      { description: 'A', amount: -0.5, type: 'loyalty', lineIndex: 0 },
      { description: 'B', amount: -0.25, type: 'loyalty', lineIndex: 0 },
      { description: 'C', amount: -0.1, type: 'loyalty', lineIndex: 1.5 },
      { description: 'D', amount: -0.1, type: 'loyalty', lineIndex: -1 },
      { description: 'E', amount: NaN, type: 'loyalty', lineIndex: 1 },
    ],
  } as any, 4.05);
  expect(byTestId(r, 'receipt-line-saving-0-1')).toHaveLength(1);
  expect(byTestId(r, 'receipt-saving-0')).toHaveLength(1);
  expect(byTestId(r, 'receipt-saving-1')).toHaveLength(1);
  expect(byTestId(r, 'receipt-line-saving-1-0')).toHaveLength(0);
});

test('empty receipt with only savings', async () => {
  const r = await render({ lineItems: [], discounts: [{ description: 'X', amount: -1, type: 'coupon', lineIndex: 0 }] }, 0);
  expect(byTestId(r, 'receipt-saving-0')).toHaveLength(1);
});
