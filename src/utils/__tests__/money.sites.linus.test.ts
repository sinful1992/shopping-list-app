/**
 * Task 248 A8 guard: the screens below print money only through formatGBP.
 * A hand-rolled `£{x.toFixed(2)}` misses negatives ("£-0.75") and NaN, and
 * reading `currency` from data printed the OCR's "GBP".
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const FILES = [
  'components/AnimatedItemCard.tsx', 'components/FrequentlyBoughtModal.tsx', 'components/PriceEditModal.tsx',
  'components/PriceHistoryModal.tsx', 'components/SizeEditModal.tsx', 'screens/budget/BudgetScreen.tsx',
  'screens/history/HistoryScreen.tsx', 'screens/history/HistoryDetailScreen.tsx', 'services/BudgetAlertService.ts',
  'screens/analytics/SmartSavingsCard.tsx', 'screens/analytics/AnalyticsScreen.tsx',
  'screens/analytics/ItemStoreComparison.tsx', 'screens/lists/ListDetailScreen.tsx',
];

describe.each(FILES)('%s', (file) => {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  it('has no hand-rolled £ amount', () => {
    expect(src).not.toMatch(/£\$?\{[^}\n]*toFixed\(2\)/);
    expect(src).not.toMatch(/£\{\(/);
  });
  it('never prints a stored currency code', () => {
    expect(src).not.toMatch(/\.currency\s*\|\|/);
  });
});
