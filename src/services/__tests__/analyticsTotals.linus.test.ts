/**
 * Task 248 A7: Analytics "Total spent" and "Spending by category" are one
 * figure. Task 250: a line with no category is not guessed and not put under
 * Other; the ring plus "not categorised" is that figure.
 * Fixture: the family's Sat 5 Dec trip — five receipt lines summing to £19.89,
 * paid £16.91 after savings, every line category null (as on 1.56.26).
 */
import { buildAnalyticsSummary, OTHER_CATEGORY } from '../analyticsAggregation';
import { Item, ShoppingList } from '../../models/types';

let n = 0;
const list = (over: Partial<ShoppingList> = {}): ShoppingList => ({
  id: `l${++n}`, name: 'Shop', familyGroupId: 'g', createdBy: 'u', createdAt: Date.UTC(2026, 11, 5),
  status: 'completed', completedAt: Date.UTC(2026, 11, 5), completedBy: 'u', receiptUrl: null, receiptData: null,
  syncStatus: 'synced', isLocked: false, lockedBy: null, lockedByName: null, lockedByRole: null, lockedAt: null,
  budget: null, storeName: 'Tesco', totalAmount: null, merchantName: null, purchaseDate: null, currency: 'GBP', ...over,
} as ShoppingList);
const item = (listId: string, name: string, price: number | null, over: Partial<Item> = {}): Item => ({
  id: `i${++n}`, listId, name, quantity: null, price, checked: true, createdBy: 'u', createdAt: 0, updatedAt: 0,
  syncStatus: 'synced', category: null, ...over,
} as Item);
const sumCats = (s: ReturnType<typeof buildAnalyticsSummary>) =>
  s.categoryBreakdown.reduce((a, c) => a + c.totalSpent, 0) + s.uncategorisedTotal;

const sat5 = list({ totalAmount: 16.91 });
const sat5Items = [
  item(sat5.id, "Aunt Bessie's 10 Glorious Golden Yorkshire Puddings 190g", 1.75),
  item(sat5.id, 'Baking Potatoes 2kg', 1.85),
  item(sat5.id, 'Large Beef Roasting Joint With Basting Fat', 11.29),
  item(sat5.id, 'Old Mout Cider Kiwi & Lime Bottle 500ml', 2.5),
  item(sat5.id, 'Old Mout Cider Pineapple & Raspberry Bottle 500ml', 2.5),
];

describe('Analytics totals agree (task 248 A7)', () => {
  it('the category ring adds up to Total spent when lines are printed before savings', () => {
    const s = buildAnalyticsSummary([sat5], new Map([[sat5.id, sat5Items]]));
    expect(s.totalSpent).toBeCloseTo(16.91, 2);
    expect(sumCats(s)).toBeCloseTo(16.91, 2);       // was 19.89 on 1.56.26
    expect(s.itemisedTotal).toBeCloseTo(16.91, 2);
    expect(s.unitemisedTotal).toBeCloseTo(0, 2);
    expect(s.savingsTotal).toBeCloseTo(2.98, 2);
    // Chosen categories on 3 of the 5 lines: the ring's % is of those 3.
    const cats = ['Frozen', 'Vegetables', 'Meat', null, null];
    const chosen = sat5Items.map((it, k) => ({ ...it, category: cats[k] }));
    const c = buildAnalyticsSummary([sat5], new Map([[sat5.id, chosen]]));
    expect(sumCats(c)).toBeCloseTo(16.91, 2);
    expect(c.categoryBreakdown.reduce((a, x) => a + x.percentage, 0)).toBeCloseTo(100, 5);
    expect(c.uncategorisedTotal).toBeCloseTo(16.91 * 5 / 19.89, 5);
  });

  it('receipt lines with no category are not guessed and not "Other" (task 250)', () => {
    const s = buildAnalyticsSummary([sat5], new Map([[sat5.id, sat5Items]]));
    expect(s.categoryBreakdown).toEqual([]);
    expect(s.categoryBreakdown.find(c => c.category === OTHER_CATEGORY)).toBeUndefined();
    expect(s.uncategorisedTotal).toBeCloseTo(16.91, 2);
    expect(s.uncategorisedNames).toHaveLength(5); // the two Old Mout ciders are two names
  });

  it('keeps a category the item already has', () => {
    const l = list({ totalAmount: 3 });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [item(l.id, 'Milk 4 pints', 3, { category: 'Cheese' })]]]));
    expect(s.categoryBreakdown[0].category).toBe('Cheese');
  });

  it('a trip paid in full (no savings) is not scaled, and unitemised spend stays unitemised', () => {
    const l = list({ totalAmount: 10 });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [item(l.id, 'Milk', 4)]]]));
    expect(sumCats(s)).toBeCloseTo(4, 5);
    expect(s.unitemisedTotal).toBeCloseTo(6, 5);
    expect(s.savingsTotal).toBe(0);
  });

  it('a trip with no receipt total counts its lines as they are', () => {
    const l = list({ totalAmount: null });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [item(l.id, 'Milk', 2), item(l.id, 'Bread', 1)]]]));
    expect(s.totalSpent).toBeCloseTo(3, 5);
    expect(sumCats(s)).toBeCloseTo(3, 5);
    expect(s.savingsTotal).toBe(0);
  });

  it('a £0.00 receipt (all free) puts nothing in the ring and does not divide by zero', () => {
    const l = list({ totalAmount: 0 });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [item(l.id, 'Milk', 2)]]]));
    expect(s.totalSpent).toBe(0);
    expect(sumCats(s)).toBe(0);
    expect(s.savingsTotal).toBeCloseTo(2, 5);
    expect(s.categoryBreakdown).toEqual([]); // no "Dairy £0.00 0%" row (ada #18025)
  });

  it('a negative receipt total (refund) is treated as £0 for the ring', () => {
    const l = list({ totalAmount: -5 });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [item(l.id, 'Milk', 2)]]]));
    expect(sumCats(s)).toBe(0);
    s.categoryBreakdown.forEach(c => expect(c.totalSpent).toBeGreaterThanOrEqual(0));
  });

  it('unchecked and unpriced lines stay out, and do not count as savings', () => {
    const l = list({ totalAmount: 2 });
    const s = buildAnalyticsSummary([l], new Map([[l.id, [
      item(l.id, 'Milk', 2), item(l.id, 'Bread', 9, { checked: false }), item(l.id, 'Eggs', null),
    ]]]));
    expect(sumCats(s)).toBeCloseTo(2, 5);
    expect(s.savingsTotal).toBe(0);
  });

  it('many trips: the ring always equals the total when every trip is itemised', () => {
    const trips = Array.from({ length: 200 }, (_, k) => list({ totalAmount: 10 + (k % 7) }));
    const map = new Map(trips.map(t => [t.id, [item(t.id, 'Milk', 8), item(t.id, 'Cider', 6, { unitQty: 2 } as Partial<Item>)]]));
    const s = buildAnalyticsSummary(trips, map);
    expect(sumCats(s)).toBeCloseTo(s.totalSpent, 6);
  });
});
