import type { ReceiptData, ReceiptDiscount } from '../../models/types';

export interface ReceiptSavings {
  /** Savings printed under a line, keyed by that line's index. */
  byLine: Map<number, ReceiptDiscount[]>;
  /** Savings with no line (or a line index the receipt doesn't have). */
  unplaced: ReceiptDiscount[];
}

/** Below a penny is rounding, not a saving. */
const PENNY = 0.005;

/**
 * Splits a receipt's savings into those shown under their line and the rest,
 * so Receipt Details lists every saving once and the lines add up to the
 * total paid (task 248 A6).
 *
 * Every amount comes back negative (money off), whichever sign it was stored
 * with. When the receipt's savings total (`totalDiscount`, the server's
 * savings block) is more than the per-line savings add up to, the difference
 * is one more unplaced saving: added once, never on top of the lines.
 */
export function savingsByLine(
  receipt: Pick<ReceiptData, 'lineItems' | 'discounts'> & Partial<Pick<ReceiptData, 'totalDiscount'>> | null | undefined,
): ReceiptSavings {
  const byLine = new Map<number, ReceiptDiscount[]>();
  const unplaced: ReceiptDiscount[] = [];
  const lineCount = receipt?.lineItems?.length ?? 0;
  let listed = 0;
  for (const raw of receipt?.discounts ?? []) {
    if (!raw || typeof raw.amount !== 'number' || !Number.isFinite(raw.amount) || Math.abs(raw.amount) < PENNY) continue;
    const saving: ReceiptDiscount = { ...raw, amount: -Math.abs(raw.amount) };
    listed += Math.abs(raw.amount);
    const i = saving.lineIndex;
    if (typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < lineCount) {
      const list = byLine.get(i) ?? [];
      list.push(saving);
      byLine.set(i, list);
    } else {
      unplaced.push(saving);
    }
  }
  const total = receipt?.totalDiscount;
  if (typeof total === 'number' && Number.isFinite(total)) {
    const rest = Math.abs(total) - listed;
    if (rest >= PENNY) {
      unplaced.push({
        description: listed > 0 ? 'Other savings' : 'Savings',
        amount: -Math.round(rest * 100) / 100,
        type: 'other',
      });
    }
  }
  return { byLine, unplaced };
}

/**
 * Label for a saving shown under its line. The OCR names a line's saving
 * after the line itself, so under that line the name read like a second item
 * (seen on the emulator, task 248); then, or with no name, it is "Saving".
 */
export function savingLabel(saving: Pick<ReceiptDiscount, 'description'>, lineDescription?: string | null): string {
  const name = (saving.description ?? '').trim();
  if (!name || name === 'Discount') return 'Saving';
  if (lineDescription && name.toLowerCase() === lineDescription.trim().toLowerCase()) return 'Saving';
  return name;
}
