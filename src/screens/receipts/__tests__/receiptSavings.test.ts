import { savingsByLine } from '../receiptSavings';

const d = (amount: number, lineIndex?: number | null, description = 's') =>
  ({ description, amount, type: 'other' as const, lineIndex });
const lines = (n: number) => Array.from({ length: n }, () => ({}) as any);

test('places by lineIndex, keeps order, several under one line', () => {
  const r = savingsByLine({ lineItems: lines(3), discounts: [d(-1, 2, 'a'), d(-2, 0), d(-3, 2, 'b')] });
  expect(r.byLine.get(2)!.map(s => s.description)).toEqual(['a', 'b']);
  expect(r.byLine.get(0)).toHaveLength(1);
  expect(r.unplaced).toEqual([]);
});

test('missing, null, negative, fractional or out-of-range index → unplaced', () => {
  const r = savingsByLine({ lineItems: lines(2), discounts: [d(-1), d(-1, null), d(-1, -1), d(-1, 0.5), d(-1, 2)] });
  expect(r.byLine.size).toBe(0);
  expect(r.unplaced).toHaveLength(5);
});

test('zero or non-numeric amounts are dropped', () => {
  const r = savingsByLine({ lineItems: lines(1), discounts: [d(0, 0), d(NaN), d(Infinity), null as any] });
  expect(r.byLine.size).toBe(0);
  expect(r.unplaced).toEqual([]);
});

test('null receipt, no discounts, no lines', () => {
  expect(savingsByLine(null).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: undefined as any, discounts: undefined as any }).byLine.size).toBe(0);
  expect(savingsByLine({ lineItems: [], discounts: [d(-1, 0)] }).unplaced).toHaveLength(1);
});
