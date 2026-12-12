import type { CategorySpending } from '../../services/analyticsAggregation';

/** The ring's last slice when its categories don't all fit (task 248). */
export const EVERYTHING_ELSE = 'Everything else';

export interface PieSlice {
  value: number;
  text: string;
  color: string;
}

/**
 * The category ring (task 250): only categories a person chose. Money on
 * lines nobody categorised, and trip money with no lines, is not a slice;
 * it stays in Total spent and the screen names it under the ring.
 *
 * A chosen "Other" is an ordinary slice. When there are more categories than
 * colours, the top (colours - 1) are shown and one grey "Everything else"
 * holds the rest of the chosen categories, so the slices add up to the
 * categorised spend and nothing else.
 */
export function buildCategoryPie(
  breakdown: CategorySpending[] | null | undefined,
  colors: string[],
  restColor: string,
): PieSlice[] {
  if (!Array.isArray(breakdown) || colors.length === 0) return [];
  const chosen = breakdown
    .filter(cat => Number.isFinite(cat.totalSpent) && cat.totalSpent >= 0.005)
    .slice()
    .sort((a, b) => b.totalSpent - a.totalSpent);
  const fits = chosen.length <= colors.length;
  const shown = fits ? chosen : chosen.slice(0, colors.length - 1);
  const data: PieSlice[] = shown.map((cat, i) => ({
    value: cat.totalSpent,
    text: cat.category,
    color: colors[i],
  }));
  if (!fits) {
    const rest = chosen.slice(colors.length - 1).reduce((sum, cat) => sum + cat.totalSpent, 0);
    if (rest >= 0.01) data.push({ value: rest, text: EVERYTHING_ELSE, color: restColor });
  }
  return data;
}

/** The "£X not categorised" line shows from a penny up; below that it is float noise. */
export function showUncategorisedLine(total: number | null | undefined): boolean {
  return typeof total === 'number' && Number.isFinite(total) && total >= 0.01;
}
