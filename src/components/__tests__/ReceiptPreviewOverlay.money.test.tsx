/**
 * Task 248 A8: the scan preview printed the OCR's currency code, "GBP3.22",
 * seen on the emulator with a gallery pick.
 */
import React from 'react';
import { Text } from 'react-native';
import { act, create, ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import ReceiptPreviewOverlay from '../ReceiptPreviewOverlay';

jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual('react-native');
  const anim = { duration: () => anim, springify: () => anim, delay: () => anim };
  return { __esModule: true, default: { View }, FadeIn: anim, FadeInDown: anim, SlideInDown: anim, FadeOut: anim };
});
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: jest.requireActual('../../styles/theme').DARK_THEME }),
}));

const textOf = (node: ReactTestInstance): string =>
  node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

test('the total shows as £, never the currency code', async () => {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <ReceiptPreviewOverlay
        state="success"
        receiptData={{ lineItems: [], discounts: [] } as any}
        totalAmount={3.22}
        merchantName="TESCO"
        purchaseDate="2026-12-11"
        error={null}
        onConfirm={jest.fn()}
        onRetake={jest.fn()}
        // what ReceiptCameraScreen passed before: the OCR's ISO code
        {...({ currency: 'GBP' } as object)}
      />,
    );
  });
  const text = r.root.findAll(n => n.type === Text).map(textOf).join('|');
  expect(text).toContain('£3.22');
  expect(text).not.toMatch(/GBP/);
});
