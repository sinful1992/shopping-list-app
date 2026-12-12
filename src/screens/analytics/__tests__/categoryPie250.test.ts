/**
 * Task 250: the category ring holds only chosen categories. The leftover of
 * Total spent is no longer a grey "Other" slice.
 */
import { buildCategoryPie, showUncategorisedLine, EVERYTHING_ELSE } from '../categoryPie';

const C = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
const cat = (category: string, totalSpent: number) => ({ category, totalSpent, itemCount: 1, percentage: 0 });

describe('buildCategoryPie', () => {
  test('null, undefined, not an array, no colours: no slices', () => {
    expect(buildCategoryPie(null, C, 'g')).toEqual([]);
    expect(buildCategoryPie(undefined, C, 'g')).toEqual([]);
    expect(buildCategoryPie({} as any, C, 'g')).toEqual([]);
    expect(buildCategoryPie([cat('Meat', 1)], [], 'g')).toEqual([]);
  });

  test('a chosen Other is an ordinary slice, in £ order', () => {
    const s = buildCategoryPie([cat('Meat', 3), cat('Other', 5)], C, 'g');
    expect(s).toEqual([{ text: 'Other', value: 5, color: 'c1' }, { text: 'Meat', value: 3, color: 'c2' }]);
  });

  test('slices add up to the chosen categories only, never a leftover', () => {
    const s = buildCategoryPie([cat('Meat', 10), cat('Dairy', 5)], C, 'g');
    expect(s.map(x => x.text)).toEqual(['Meat', 'Dairy']);
    expect(s.reduce((a, x) => a + x.value, 0)).toBe(15);
  });

  test('exactly six: all six, no Everything else', () => {
    const s = buildCategoryPie(['A', 'B', 'C', 'D', 'E', 'F'].map((n, i) => cat(n, 6 - i)), C, 'g');
    expect(s).toHaveLength(6);
    expect(s.map(x => x.text)).not.toContain(EVERYTHING_ELSE);
  });

  test('seven or more: top five + Everything else holding the rest of the chosen ones', () => {
    const s = buildCategoryPie(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((n, i) => cat(n, 8 - i)), C, 'grey');
    expect(s.map(x => x.text)).toEqual(['A', 'B', 'C', 'D', 'E', EVERYTHING_ELSE]);
    expect(s[5]).toEqual({ text: EVERYTHING_ELSE, value: 3 + 2 + 1, color: 'grey' });
    expect(s.reduce((a, x) => a + x.value, 0)).toBe(36);
  });

  test('zero, NaN and sub-penny categories are not slices', () => {
    const s = buildCategoryPie([cat('Meat', 2), cat('Zero', 0), cat('Nan', NaN), cat('Dust', 0.001)], C, 'g');
    expect(s.map(x => x.text)).toEqual(['Meat']);
  });

  test('unsorted input is sorted, and the input array is not changed', () => {
    const input = [cat('Small', 1), cat('Big', 9)];
    const s = buildCategoryPie(input, C, 'g');
    expect(s.map(x => x.text)).toEqual(['Big', 'Small']);
    expect(input.map(x => x.category)).toEqual(['Small', 'Big']);
  });
});

describe('showUncategorisedLine', () => {
  test.each([
    [0.01, true], [12.4, true], [0.0099, false], [0, false], [-1, false],
    [NaN, false], [Infinity, false], [undefined, false], [null, false],
  ])('%p -> %p', (v, want) => expect(showUncategorisedLine(v as any)).toBe(want));
});
