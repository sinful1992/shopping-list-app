/**
 * Task 248 L3: receipt-style names get a category from their words.
 * The first table is the family's real receipt lines from Nov–Dec 2026, which
 * all landed in "Other" on 1.56.26.
 */
import CategoryService, { guessCategoryFromName, CATEGORY_KEYWORD_RULES } from '../CategoryService';

const REAL: Array<[string, string]> = [
  ['Costa coffee Standard', 'Tea & Coffee'],
  ["Aunt Bessie's 10 Glorious Golden Yorkshire Puddings 190g", 'Frozen'],
  ['Baking Potatoes 2kg', 'Vegetables'],
  ['Large Beef Roasting Joint With Basting Fat', 'Meat'],
  ['Old Mout Cider Kiwi & Lime Bottle 500ml', 'Alcohol'],
  ['Old Mout Cider Pineapple & Raspberry Bottle 500ml', 'Alcohol'],
  ['Arctic Coffee Café Latte 330ml', 'Tea & Coffee'],
  ['Croissants 8 Pack', 'Bakery'],
  ['Hartleys M/pack Rte Strawberry Jelly 6 X 125g', 'Snacks & Sweets'],
  ['Aero Orange & Chocolate Mousse 4 X', 'Dairy'],
  ['Arctic Coffee Caramel Latte 330ml', 'Tea & Coffee'],
  ["Kellogg's Bluey Strawberry & White Chocolate Snack Bars 4x25g", 'Snacks & Sweets'],
  ['Bananas Loose 1.085 kg @ (£0.90/kg)', 'Fruit'],
  ['Bisto Best Beef Gravy 250g', 'Cooking & Condiments'],
  ['Finest British 10 Cumberland Sausages 667g', 'Meat'],
  ['Guylian Seashells Boxed Chocolates 250g', 'Snacks & Sweets'],
  ['Hovis Wholemeal Tasty Medium Bread 800g', 'Bakery'],
  ['Milk 2.272l, 4 Pints', 'Dairy'],
  ['Monster Energy Ultra Vice Guava 500ml', 'Soft Drinks'],
  ["Movitie's Jaffa Cakes Original Biscuits Triple Pack 363g", 'Snacks & Sweets'],
  ['Vitabiotics Wellkid Multivitamin Liquid - Natural Orange Flavour 150ml', 'Medicine'],
  ['Foxs viennese biscuits', 'Snacks & Sweets'],
  ['Mince pastry pies', 'Bakery'],
  ['Pringles Sour & cream', 'Snacks & Sweets'],
  ['WALKeRS BBQ', 'Snacks & Sweets'],
  ['WLKRS SENS SWT N', 'Snacks & Sweets'],
  ['Pampers Baby Dry Nappy Pants Size 5 Jumbo+ 64 Pack', 'Personal Care'],
];

const TRAPS: Array<[string, string | null]> = [
  ['Ribeye steak', 'Meat'],            // "tea" must not fire inside "steak"
  ['Graham crackers', 'Snacks & Sweets'], // "ham" not inside "Graham"
  ['Watercress', 'Salad & Herbs'],     // not "water"
  ['Rice Krispies', 'Cereals'],
  ['Toilet Roll 9 pack', 'Kitchen & Paper'], // not Bakery "roll"
  ['Chicken soup 400g', 'Tins & Packets'],   // rightmost noun
  ['Chicken breast fillets', 'Meat'],
  ['Strawberries 400g', 'Fruit'],
  ['Cherry tomatoes', 'Salad & Herbs'],
  ['Orange juice 1L', 'Soft Drinks'],
  ['Vanilla ice cream', 'Frozen'],
  ['Mince pies 6 pack', 'Snacks & Sweets'],
  ['Baked beans 4x415g', 'Tins & Packets'],
  ['Fish fingers', 'Fish'],
  ['Robinsons orange squash', 'Soft Drinks'],
  ['Mature cheddar 400g', 'Cheese'],
  ['Free range eggs 12', 'Dairy'],
  ['Persil bio washing liquid', 'Cleaning'],
  ['Calpol 6+ sugar free', 'Medicine'],
];

describe('guessCategoryFromName', () => {
  it.each(REAL)('real receipt line %p → %p', (name, want) => {
    expect(guessCategoryFromName(name)).toBe(want);
  });

  it.each(TRAPS)('%p → %p', (name, want) => {
    expect(guessCategoryFromName(name)).toBe(want);
  });

  it.each([[''], ['   '], ['123 456g'], ['£!?'], ['Xyzzy plugh'], [null], [undefined]])('no guess for %p', (name) => {
    expect(guessCategoryFromName(name as string)).toBeNull();
  });

  it('copes with a very long name', () => {
    const long = `${'word '.repeat(5000)}milk`;
    expect(guessCategoryFromName(long)).toBe('Dairy');
  });

  it('only ever returns picker categories, never a legacy bucket or Other', () => {
    const picker = new Set(CategoryService.getPickerCategories().map(c => c.id));
    for (const [cat] of CATEGORY_KEYWORD_RULES) {
      expect(picker.has(cat)).toBe(true);
      expect(cat).not.toBe('Other');
    }
  });
});
