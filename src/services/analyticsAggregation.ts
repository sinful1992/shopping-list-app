import { Item, ShoppingList } from '../models/types';
import { itemGroupKey } from '../utils/itemGrouping';

/**
 * Pure aggregation behind AnalyticsService.
 *
 * Split out from the service so the arithmetic can be tested without a
 * database: the service does the I/O, this does the sums.
 */

export interface SpendingByStore {
  storeName: string;
  totalSpent: number;
  tripCount: number;
  averagePerTrip: number;
}

export interface SpendingTrend {
  date: number;
  amount: number;
  tripCount: number;
}

export interface TopItem {
  /** A spelling the user actually typed — this is written back into lists. */
  name: string;
  /** Lists the item appeared on. Not a unit count; see unitsPurchased. */
  purchaseCount: number;
  unitsPurchased: number;
  totalSpent: number;
  /** Spend per unit, so a 6-pack does not read as the price of one. */
  averagePrice: number;
}

export interface CategorySpending {
  category: string;
  totalSpent: number;
  itemCount: number;
  percentage: number;
}

export type TrendBucket = 'week' | 'month';

export interface AnalyticsSummary {
  totalSpent: number;
  totalTrips: number;
  averagePerTrip: number;
  itemsPurchased: number;
  mostFrequentStore: string | null;
  topItems: TopItem[];
  spendingByStore: SpendingByStore[];
  spendingTrend: SpendingTrend[];
  /** Which unit spendingTrend is bucketed into, so the UI can label it. */
  trendBucket: TrendBucket;
  categoryBreakdown: CategorySpending[];
  /** Trip counts indexed by JS weekday, Sunday first. */
  tripsByWeekday: number[];
  /**
   * Spend that reached a priced, bought item — what categoryBreakdown sums to.
   * A trip whose lines add up to more than it cost (till savings, a predicted
   * price above the real one) counts its lines scaled down to what was paid,
   * so this never exceeds totalSpent.
   */
  itemisedTotal: number;
  /** Receipt spend with no item behind it. Never negative. */
  unitemisedTotal: number;
  /**
   * How much the bought lines came to above what the trips cost, summed over
   * trips: mostly till savings (Clubcard, multibuy) that the lines are printed
   * before. Shown so the category ring can say why its lines were scaled.
   */
  savingsTotal: number;
  /**
   * Task 250: paid (after the per-trip scale) on bought lines nobody gave a
   * category. In totalSpent and itemisedTotal, not in categoryBreakdown.
   * Not unitemisedTotal, which is trip money with no line at all.
   */
  uncategorisedTotal: number;
  /** The names behind uncategorisedTotal, so a person can set each one. */
  uncategorisedNames: UncategorisedName[];
}

export interface UncategorisedName {
  /** The most-used spelling, for display. */
  name: string;
  /** name.toLowerCase().trim(): the key the family's category history uses. */
  key: string;
  /** Paid, after the per-trip savings scale. */
  total: number;
  /** The bought items with no category, to set when a person picks one. */
  itemIds: string[];
}

export interface AggregationOptions {
  topItemsLimit?: number;
  trendBucket?: TrendBucket;
  /**
   * The period the caller asked for, so the trend can span it whether or not
   * a trip fell in each bucket. Without them the series only covers the
   * buckets that happen to contain a trip, so it cannot show a quiet stretch
   * at either end of the window.
   */
  windowStart?: number;
  windowEnd?: number;
}

const DEFAULT_TOP_ITEMS = 10;

/**
 * The bucket for trips with no store on them.
 *
 * It has to stay in spendingByStore or the breakdown stops adding up to the
 * period total, the same way category percentages did before 1.39.13. But it
 * is not a shop: it never wins a superlative, and it sorts last however much
 * spend it holds. The UI gives it a label that does not read like a name.
 */
export const UNKNOWN_STORE = 'Unknown';

/**
 * The 'Other' category id. Since task 250 it is only ever a category a person
 * picked: a line with no category is uncategorised, never filed under Other.
 */
export const OTHER_CATEGORY = 'Other';

/**
 * Calendar months are too coarse for a 30-day window.
 *
 * A month-bucketed 30-day period straddles two calendar months, so the trend
 * was a two-point line comparing a few days against a full month — a cliff or
 * a spike that is an artefact of today's date, not of spending. And when every
 * trip happened to fall inside one calendar month the chart had a single point
 * and vanished behind "not enough data". Weeks give 4–5 comparable buckets.
 */
export function bucketFor(daysBack: number): TrendBucket {
  return daysBack <= 31 ? 'week' : 'month';
}

/** Midnight on the Monday of this date's week, local time. */
function startOfWeek(date: Date): number {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  // getDay() is Sunday-first; shift so Monday starts the week.
  const daysSinceMonday = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - daysSinceMonday);
  return start.getTime();
}

function startOfMonth(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function startOfBucket(timestamp: number, bucket: TrendBucket): number {
  const date = new Date(timestamp);
  return bucket === 'week' ? startOfWeek(date) : startOfMonth(date);
}

/**
 * Local-calendar arithmetic, not `+ 7 * 86400000`: a week that crosses a
 * clock change is 23 or 25 hours longer, and the offset would slide the
 * bucket start off midnight and eventually into the previous day.
 */
function nextBucketStart(bucketStart: number, bucket: TrendBucket): number {
  const date = new Date(bucketStart);
  if (bucket === 'week') date.setDate(date.getDate() + 7);
  else date.setMonth(date.getMonth() + 1);
  return date.getTime();
}

/**
 * A quiet week is data, not an absence of it.
 *
 * The series only ever held buckets that contained a trip, so three weeks
 * without a shop simply did not exist and the line joined the bucket either
 * side of them: a steady decline drawn over what was actually one big shop
 * and then nothing. The x-axis was ordinal when it reads as temporal. Weekly
 * bucketing made this far likelier than the monthly bucketing it replaced,
 * since a gap only has to be days long to drop a bucket.
 *
 * The span covers the requested window where the caller gave one, widened to
 * hold any trip outside it, so a period ending in a quiet fortnight shows the
 * fortnight.
 */
function fillEmptyBuckets(
  trendData: Map<number, { amount: number; count: number }>,
  bucket: TrendBucket,
  windowStart: number | undefined,
  windowEnd: number | undefined,
): void {
  const observed = Array.from(trendData.keys());
  const bounds = [...observed];
  if (windowStart !== undefined) bounds.push(startOfBucket(windowStart, bucket));
  if (windowEnd !== undefined) bounds.push(startOfBucket(windowEnd, bucket));
  if (bounds.length === 0) return;

  const last = Math.max(...bounds);
  let cursor = Math.min(...bounds);
  // A guard, not a limit: 365 days is 13 monthly buckets and 30 days is 5.
  // It only catches a nonsense window, where the alternative is a hang.
  let remaining = 400;
  while (cursor <= last && remaining-- > 0) {
    if (!trendData.has(cursor)) trendData.set(cursor, { amount: 0, count: 0 });
    cursor = nextBucketStart(cursor, bucket);
  }
}

/** Divide without ever handing NaN or Infinity to a chart. */
export function safeDiv(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

/**
 * What an item actually cost.
 *
 * Item.price is per-unit app-wide — ReceiptMatchScreen derives it from a
 * receipt line by dividing, and both the running total and the History totals
 * multiply it back up. Analytics summed the bare price, so six eggs at £2.50
 * counted as £2.50.
 */
function lineTotal(item: Item): number {
  return (item.price ?? 0) * (item.unitQty ?? 1);
}

/**
 * Whether an item counts as bought.
 *
 * Completing a trip leaves unchecked items on the list — completeShoppingFast
 * only records how many there were. Those items keep whatever price was
 * predicted or typed for them, so counting every priced item inflated spend
 * with things that were never bought. Same trap shoppingStats documents for
 * the running total (v1.30.2).
 */
function wasBought(item: Item): boolean {
  return item.checked && item.price !== null;
}

/** Total attributed to a completed list: receipt total when known, item sum otherwise. */
function listTotalFor(list: ShoppingList, items: Item[]): number {
  if (list.totalAmount !== null && list.totalAmount !== undefined) return list.totalAmount;
  return items.reduce((sum, item) => (wasBought(item) ? sum + lineTotal(item) : sum), 0);
}

export function buildAnalyticsSummary(
  lists: ShoppingList[],
  itemsByList: Map<string, Item[]>,
  options: AggregationOptions = {},
): AnalyticsSummary {
  const topItemsLimit = options.topItemsLimit ?? DEFAULT_TOP_ITEMS;
  const trendBucket = options.trendBucket ?? 'month';

  let totalSpent = 0;
  let itemisedTotal = 0;
  let savingsTotal = 0;
  let itemsPurchased = 0;
  let uncategorisedTotal = 0;
  const uncategorised = new Map<string, { total: number; itemIds: string[]; spellings: Map<string, number> }>();
  const storeData: { [store: string]: { total: number; count: number } } = {};
  const categoryData: { [category: string]: { total: number; count: number } } = {};
  const trendData = new Map<number, { amount: number; count: number }>();
  const tripsByWeekday = [0, 0, 0, 0, 0, 0, 0];

  // Keyed on itemGroupKey so "avocado" and "avocados" are one row, matching
  // the Prices tab. The key is a lookup value and must never be rendered
  // ("hummus" keys as "hummu"), so each group carries the spellings the user
  // typed and the most-used one becomes the label.
  const itemData = new Map<string, {
    purchaseCount: number;
    unitsPurchased: number;
    totalSpent: number;
    spellings: Map<string, number>;
  }>();

  for (const list of lists) {
    const items = itemsByList.get(list.id) ?? [];
    const listTotal = listTotalFor(list, items);

    totalSpent += listTotal;

    const store = list.storeName || UNKNOWN_STORE;
    if (!storeData[store]) storeData[store] = { total: 0, count: 0 };
    storeData[store].total += listTotal;
    storeData[store].count += 1;

    const date = new Date(list.completedAt || list.createdAt);
    tripsByWeekday[date.getDay()] += 1;

    const bucketStart = trendBucket === 'week' ? startOfWeek(date) : startOfMonth(date);
    const bucket = trendData.get(bucketStart);
    if (bucket) {
      bucket.amount += listTotal;
      bucket.count += 1;
    } else {
      trendData.set(bucketStart, { amount: listTotal, count: 1 });
    }

    // Task 248 A7: Analytics showed "Total spent £145.68" beside a category
    // ring of £159, because a receipt's lines are printed before its savings.
    // The trip's lines are scaled to what it cost, so the ring and the total
    // are one figure; the difference is reported as savingsTotal.
    const linesSum = items.reduce((sum, item) => (wasBought(item) ? sum + lineTotal(item) : sum), 0);
    const scale = linesSum > listTotal && linesSum > 0 ? Math.max(0, listTotal) / linesSum : 1;
    if (scale < 1) savingsTotal += linesSum - Math.max(0, listTotal);

    for (const item of items) {
      if (!wasBought(item)) continue;

      const spent = lineTotal(item);
      const paid = spent * scale;
      const units = item.unitQty ?? 1;
      itemisedTotal += paid;
      itemsPurchased += 1;

      const key = itemGroupKey(item.name) || item.name.toLowerCase();
      let group = itemData.get(key);
      if (!group) {
        group = { purchaseCount: 0, unitsPurchased: 0, totalSpent: 0, spellings: new Map() };
        itemData.set(key, group);
      }
      group.purchaseCount += 1;
      group.unitsPurchased += units;
      group.totalSpent += spent;
      group.spellings.set(item.name, (group.spellings.get(item.name) ?? 0) + 1);

      // Task 250: only a category a person chose goes in the ring. A line
      // with none is not guessed and not put under Other; it stays in the
      // totals and is listed so a person can set it.
      const category = item.category && item.category.trim() ? item.category : null;
      if (!category) {
        uncategorisedTotal += paid;
        const nameKey = (item.name || '').toLowerCase().trim();
        let entry = uncategorised.get(nameKey);
        if (!entry) {
          entry = { total: 0, itemIds: [], spellings: new Map() };
          uncategorised.set(nameKey, entry);
        }
        entry.total += paid;
        entry.itemIds.push(item.id);
        entry.spellings.set(item.name, (entry.spellings.get(item.name) ?? 0) + 1);
        continue;
      }
      if (!categoryData[category]) categoryData[category] = { total: 0, count: 0 };
      categoryData[category].total += paid;
      categoryData[category].count += 1;
    }
  }

  const spendingByStore: SpendingByStore[] = Object.entries(storeData)
    .map(([storeName, data]) => ({
      storeName,
      totalSpent: data.total,
      tripCount: data.count,
      averagePerTrip: safeDiv(data.total, data.count),
    }))
    .sort((a, b) => {
      if (a.storeName === UNKNOWN_STORE) return 1;
      if (b.storeName === UNKNOWN_STORE) return -1;
      return b.totalSpent - a.totalSpent;
    });

  const namedStores = spendingByStore.filter(store => store.storeName !== UNKNOWN_STORE);
  const mostFrequentStore = namedStores.length > 0
    ? namedStores.reduce((max, store) => (store.tripCount > max.tripCount ? store : max)).storeName
    : null;

  const topItems: TopItem[] = Array.from(itemData.values())
    .map(data => ({
      name: mostUsedSpelling(data.spellings),
      purchaseCount: data.purchaseCount,
      unitsPurchased: data.unitsPurchased,
      totalSpent: data.totalSpent,
      averagePrice: safeDiv(data.totalSpent, data.unitsPurchased),
    }))
    .sort((a, b) => b.purchaseCount - a.purchaseCount)
    .slice(0, topItemsLimit);

  fillEmptyBuckets(trendData, trendBucket, options.windowStart, options.windowEnd);

  const spendingTrend: SpendingTrend[] = Array.from(trendData.entries())
    .map(([date, data]) => ({ date, amount: data.amount, tripCount: data.count }))
    .sort((a, b) => a.date - b.date);

  // Against the categorised total, not the receipt total: receipts carry
  // unitemised spend and (task 250) uncategorised lines, neither of which is
  // in the ring, and dividing by the wrong one gave a breakdown that did not
  // add up to 100%.
  const categorisedTotal = Object.values(categoryData).reduce((sum, data) => sum + data.total, 0);
  // A category whose spend scaled to nothing (a £0.00 or refunded trip) is
  // not shown as a "£0.00 0%" row.
  const categoryBreakdown: CategorySpending[] = Object.entries(categoryData)
    .filter(([, data]) => data.total >= 0.005)
    .map(([category, data]) => ({
      category,
      totalSpent: data.total,
      itemCount: data.count,
      percentage: safeDiv(data.total, categorisedTotal) * 100,
    }))
    .sort((a, b) => b.totalSpent - a.totalSpent);

  return {
    totalSpent,
    totalTrips: lists.length,
    averagePerTrip: safeDiv(totalSpent, lists.length),
    itemsPurchased,
    mostFrequentStore,
    topItems,
    spendingByStore,
    spendingTrend,
    trendBucket,
    categoryBreakdown,
    tripsByWeekday,
    itemisedTotal,
    // Lines are scaled per trip, so this is only ever float noise below zero;
    // the clamp stays because a negative slice renders as garbage.
    unitemisedTotal: Math.max(0, totalSpent - itemisedTotal),
    savingsTotal,
    uncategorisedTotal,
    uncategorisedNames: Array.from(uncategorised.entries())
      .map(([key, data]) => ({
        name: mostUsedSpelling(data.spellings),
        key,
        total: data.total,
        itemIds: data.itemIds,
      }))
      // A nameless line can't be remembered by name; it stays in the total.
      .filter(entry => entry.key !== '' && entry.total >= 0.005)
      .sort((a, b) => b.total - a.total),
  };
}

function mostUsedSpelling(spellings: Map<string, number>): string {
  let best = '';
  let bestCount = -1;
  for (const [spelling, count] of spellings) {
    if (count > bestCount) {
      best = spelling;
      bestCount = count;
    }
  }
  return best;
}
