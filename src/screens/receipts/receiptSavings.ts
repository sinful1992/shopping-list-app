import type { ReceiptData, ReceiptDiscount } from '../../models/types';

export interface ReceiptSavings {
  /** Savings printed under a line, keyed by that line's index. */
  byLine: Map<number, ReceiptDiscount[]>;
  /** Savings with no line (or a line index the receipt doesn't have). */
  unplaced: ReceiptDiscount[];
}

/**
 * Splits a receipt's savings into those shown under their line and the rest,
 * so Receipt Details lists every saving once and the lines add up to the
 * total paid (task 248 A6). A saving's amount is shown as stored (negative).
 */
export function savingsByLine(receipt: Pick<ReceiptData, 'lineItems' | 'discounts'> | null | undefined): ReceiptSavings {
  const byLine = new Map<number, ReceiptDiscount[]>();
  const unplaced: ReceiptDiscount[] = [];
  const lineCount = receipt?.lineItems?.length ?? 0;
  for (const saving of receipt?.discounts ?? []) {
    if (!saving || !Number.isFinite(saving.amount) || saving.amount === 0) continue;
    const i = saving.lineIndex;
    if (typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < lineCount) {
      const list = byLine.get(i) ?? [];
      list.push(saving);
      byLine.set(i, list);
    } else {
      unplaced.push(saving);
    }
  }
  return { byLine, unplaced };
}
