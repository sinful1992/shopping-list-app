import { savingLabel, savingsByLine } from '../receiptSavings';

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

test('zero, sub-penny or non-numeric amounts are dropped', () => {
  const r = savingsByLine({ lineItems: lines(1), discounts: [d(0, 0), d(NaN), d(Infinity), null as any] });
  expect(r.byLine.size).toBe(0);
  expect(r.unplaced).toEqual([]);
});

test('null receipt, no discounts, no lines', () => {
  expect(savingsByLine(null).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: undefined as any, discounts: undefined as any }).byLine.size).toBe(0);
  expect(savingsByLine({ lineItems: [], discounts: [d(-1, 0)] }).unplaced).toHaveLength(1);
});

// linus #18027: a savings block with no per-line savings, and savings stored positive.
test('a savings total with no per-line savings shows as one Savings row', () => {
  const r = savingsByLine({ lineItems: lines(2), discounts: [], totalDiscount: 0.85 });
  expect(r.unplaced).toEqual([{ description: 'Savings', amount: -0.85, type: 'other' }]);
});

test('only the part of the savings total not already listed is added, never twice', () => {
  const r = savingsByLine({ lineItems: lines(2), discounts: [d(-0.5, 0)], totalDiscount: -1.25 });
  expect(r.byLine.get(0)![0].amount).toBe(-0.5);
  expect(r.unplaced).toEqual([{ description: 'Other savings', amount: -0.75, type: 'other' }]);
});

test('a savings total equal to (or below) the listed savings adds nothing', () => {
  expect(savingsByLine({ lineItems: lines(1), discounts: [d(-0.5, 0)], totalDiscount: 0.5 }).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: lines(1), discounts: [d(-0.5, 0)], totalDiscount: 0.504 }).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: lines(1), discounts: [d(-0.5, 0)], totalDiscount: 0.2 }).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: lines(1), discounts: [], totalDiscount: null }).unplaced).toEqual([]);
  expect(savingsByLine({ lineItems: lines(1), discounts: [], totalDiscount: NaN }).unplaced).toEqual([]);
});

test('a saving stored positive is shown as money off', () => {
  const r = savingsByLine({ lineItems: lines(1), discounts: [d(0.75, 0), d(0.2)] });
  expect(r.byLine.get(0)![0].amount).toBe(-0.75);
  expect(r.unplaced[0].amount).toBe(-0.2);
});

describe('savingLabel', () => {
  // task 248 emulator: "Old Mout Cider … 500ml  -£0.25" under the same line read as a second item.
  test('the line\'s own name, empty or the OCR default → "Saving"', () => {
    expect(savingLabel({ description: 'Old Mout Cider 500ml' }, 'Old Mout Cider 500ml')).toBe('Saving');
    expect(savingLabel({ description: ' old mout cider 500ml ' }, 'Old Mout Cider 500ml')).toBe('Saving');
    expect(savingLabel({ description: '' }, 'Milk')).toBe('Saving');
    expect(savingLabel({ description: 'Discount' })).toBe('Saving');
    expect(savingLabel({ description: null as any })).toBe('Saving');
  });
  test('a real saving name is kept', () => {
    expect(savingLabel({ description: 'Clubcard Price' }, 'Milk')).toBe('Clubcard Price');
    expect(savingLabel({ description: 'Other savings' })).toBe('Other savings');
  });
});
