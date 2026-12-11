import { formatGBP } from '../money';

describe('formatGBP', () => {
  it.each([
    [5.5, '£5.50'],
    [0, '£0.00'],
    [-0, '£0.00'],
    [-0.75, '-£0.75'],
    [-0.004, '£0.00'],
    [1.005, '£1.01'],
    [2.675, '£2.68'],
    [99999.99, '£99999.99'],
    [1234567.891, '£1234567.89'],
    [NaN, '£0.00'],
    [Infinity, '£0.00'],
    [-Infinity, '£0.00'],
  ])('formatGBP(%p) = %p', (n, want) => {
    expect(formatGBP(n as number)).toBe(want);
  });

  it('never prints the ISO code', () => {
    expect(formatGBP(5.5)).not.toMatch(/GBP/);
  });

  it('copes with a non-number from loose data', () => {
    expect(formatGBP(undefined as unknown as number)).toBe('£0.00');
    expect(formatGBP('3' as unknown as number)).toBe('£0.00');
  });
});
