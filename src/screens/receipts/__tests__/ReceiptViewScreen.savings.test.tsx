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

test('a saving printed under a line shows right under it, negative, in £', async () => {
  const r = await render({
    lineItems: [line('Beef Joint', 29.03), line('Yorkshire Puddings', 2.5)],
    discounts: [{ description: 'Clubcard Price', amount: -17.74, type: 'loyalty', lineIndex: 0 }],
  }, 13.79);
  const row = byTestId(r, 'receipt-line-saving-0-0');
  expect(row).toHaveLength(1);
  expect(textOf(row[0])).toBe('Clubcard Price-£17.74');
});

test('savings with no line go in a Savings block before the total', async () => {
  const r = await render({
    lineItems: [line('Milk', 1.65), line('Bread', 1.2)],
    discounts: [
      { description: 'Multibuy 2 for £2', amount: -0.85, type: 'promotion' },
      { description: 'Coupon', amount: -0.5, type: 'coupon', lineIndex: 7 },
    ],
  }, 1.5);
  const text = allText(r);
  expect(text).toContain('Savings');
  expect(textOf(byTestId(r, 'receipt-saving-0')[0])).toBe('Multibuy 2 for £2-£0.85');
  expect(textOf(byTestId(r, 'receipt-saving-1')[0])).toBe('Coupon-£0.50');
  expect(text.indexOf('Savings')).toBeLessThan(text.indexOf('TOTAL'));
});

test('money shows as £, never the currency code', async () => {
  const r = await render({ lineItems: [line('Milk', 1.65)] }, 5.5, 'GBP');
  const text = allText(r).join('|');
  expect(text).not.toMatch(/GBP/);
  expect(text).toContain('£1.65');
  expect(text).toContain('£5.50');
});

test('a receipt without savings shows no Savings block', async () => {
  const r = await render({ lineItems: [line('Milk', 1.65)] }, 1.65);
  expect(allText(r)).not.toContain('Savings');
});

test('an old receipt with no discounts field still renders', async () => {
  const r = await render({ lineItems: [line('Milk', 1.65)], discounts: undefined } as any, 1.65);
  expect(allText(r)).toContain('TOTAL');
});

// Task 248 A5: there is no Storage bucket, so a photo scanned on another
// phone never arrives; the note said it would "once uploaded".
test('a photo scanned on another phone: no promise that it will arrive', async () => {
  const r = await render({ lineItems: [line('Milk', 1.65)] }, 1.65, 'GBP', '/data/user/0/app/cache/other.jpg');
  await act(async () => { r.root.findByType(Image).props.onError(); });
  const note = r.root.findAll(n => n.type === Text && n.props.testID === 'receipt-photo-elsewhere');
  expect(note).toHaveLength(1);
  const text = textOf(note[0]);
  expect(text).toContain('only on the phone that scanned it');
  expect(text).not.toMatch(/upload/i);
  expect(allText(r).join('|')).not.toMatch(/once .*uploaded/i);
});

// linus #18027: the server's savings block (totalDiscount) with no per-line savings.
test('a savings block with no per-line savings shows before the total', async () => {
  const r = await render({ lineItems: [line('Milk', 1.65), line('Bread', 1.2)], discounts: [], totalDiscount: 0.85 }, 2);
  expect(textOf(byTestId(r, 'receipt-saving-0')[0])).toBe('Savings-£0.85');
});

test('a saving stored positive shows as money off', async () => {
  const r = await render({
    lineItems: [line('Milk', 1.65)],
    discounts: [{ description: 'Clubcard Price', amount: 0.75, type: 'loyalty', lineIndex: 0 }],
  }, 0.9);
  expect(textOf(byTestId(r, 'receipt-line-saving-0-0')[0])).toBe('Clubcard Price-£0.75');
});

test('a saving named after its own line reads "Saving", not the item again', async () => {
  const r = await render({
    lineItems: [line('Old Mout Cider 500ml', 2.75)],
    discounts: [{ description: 'Old Mout Cider 500ml', amount: -0.25, type: 'loyalty', lineIndex: 0 }],
  }, 2.5);
  expect(textOf(byTestId(r, 'receipt-line-saving-0-0')[0])).toBe('Saving-£0.25');
});
