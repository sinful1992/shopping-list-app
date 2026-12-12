/**
 * Task 249: two of the three live receipt names still left in "Other" after
 * 1.56.29 get a place; names near the new rules keep theirs.
 */
import { guessCategoryFromName } from '../CategoryService';

const CASES: Array<[string, string | null]> = [
  // The three live names (Barkus, Nov–Dec 2026).
  // No pet category in the picker and Household is a legacy bucket, so pet
  // food stays unplaced (shown as Other) rather than guessed wrong.
  ['Dog food', null],
  ['PEDIGREE Adult Dog Food Chicken in Jelly 12x100g', null],
  ['Whiskas 1+ Cat Food Fish Selection', null],
  ['Tesco Cat Treats Salmon', null],
  ['Dog Biscuits 1kg', null],
  ['Felix As Good As It Looks Beef', null],
  ['FRANKFURTERS', 'Meat'],
  ["FOX'S GOLDEN CRM", 'Snacks & Sweets'],
  // Words near the new rules keep their old places.
  ['Hot dog rolls', 'Bakery'],
  ['Hot dog sausages', 'Meat'],
  ['Felixstowe sausages', 'Meat'],
  ['Catering size baked beans', 'Tins & Packets'],
  ['dogma', null],
  ['catalogue', null],
  // Frankfurter: rightmost noun still wins.
  ['Frankfurter rolls', 'Bakery'],
  ['Herta Frankfurters 8 pack', 'Meat'],
  // Cream stays Dairy unless a brand says otherwise.
  ['Double cream 300ml', 'Dairy'],
  ['Foxs viennese biscuits', 'Snacks & Sweets'],
];

describe('guessCategoryFromName, task 249 rules', () => {
  it.each(CASES)('%s -> %s', (name, want) => {
    expect(guessCategoryFromName(name)).toBe(want);
  });
});
