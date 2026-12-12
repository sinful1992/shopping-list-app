/**
 * CategoryService
 * Manages predefined categories for shopping list items
 * Sprint 6: Category Organization
 *
 * Two rules govern this file.
 *
 * 1. An `id` is permanent. It is what lands in items.category, in
 *    category_history.category, in store_layouts.category_order, and — raw,
 *    unescaped — as a Firebase RTDB path segment in CategoryHistoryService.
 *    Renaming one orphans all four. `name` is the display label and is free to
 *    change; `id` is not.
 * 2. Because ids become RTDB keys, none may contain . # $ [ ] or /.
 *    CategoryService.test.ts asserts this.
 *
 * The four `legacy` entries are the old coarse buckets, kept so existing items
 * keep rendering and grouping exactly as before. They are excluded from the
 * picker (getPickerCategories) but stay in getCategories(), which is what
 * completeCategoryOrder reads — dropping them would hide their items entirely.
 * They sit next to the categories they were split into so a leftover item still
 * appears in roughly the right place on the shop walk, and they drain naturally
 * as items get re-edited.
 *
 * Declaration order below IS the display order. sortOrder is kept consistent
 * but nothing reads it.
 */

export type CategoryType =
  // Fresh
  | 'Fruit'
  | 'Vegetables'
  | 'Salad & Herbs'
  | 'Produce'
  | 'Bakery'
  // Chilled & frozen
  | 'Dairy'
  | 'Cheese'
  | 'Deli & Chilled'
  | 'Meat'
  | 'Fish'
  | 'Frozen'
  // Cupboard
  | 'Tins & Packets'
  | 'Pasta & Rice'
  | 'Cereals'
  | 'Cooking & Condiments'
  | 'Snacks & Sweets'
  | 'Pantry'
  // Drinks
  | 'Soft Drinks'
  | 'Tea & Coffee'
  | 'Alcohol'
  | 'Beverages'
  // Household
  | 'Cleaning'
  | 'Kitchen & Paper'
  | 'Household'
  | 'Personal Care'
  | 'Medicine'
  | 'Other';

export type CategoryGroup =
  | 'Fresh'
  | 'Chilled & Frozen'
  | 'Cupboard'
  | 'Drinks'
  | 'Household';

export interface Category {
  id: CategoryType;
  name: string;
  icon: string;
  color: string;
  sortOrder: number;
  /** Retired bucket: still renders and groups, but not offered in the picker. */
  legacy?: boolean;
  /** Section heading in the picker. */
  group: CategoryGroup;
}

class CategoryService {
  private static instance: CategoryService;

  private readonly categories: Category[] = [
    // Fresh — Produce split three ways; docs/store-layouts.md records that
    // fruit, veg and prepared salad sit in separate bays.
    { id: 'Fruit', name: 'Fruit', icon: '🍎', color: '#43A047', sortOrder: 1, group: 'Fresh' },
    { id: 'Vegetables', name: 'Vegetables', icon: '🥕', color: '#2E7D32', sortOrder: 2, group: 'Fresh' },
    { id: 'Salad & Herbs', name: 'Salad & Herbs', icon: '🥗', color: '#689F38', sortOrder: 3, group: 'Fresh' },
    { id: 'Produce', name: 'Produce', icon: '🥬', color: '#4CAF50', sortOrder: 4, legacy: true, group: 'Fresh' },
    { id: 'Bakery', name: 'Bakery', icon: '🍞', color: '#FF9800', sortOrder: 5, group: 'Fresh' },

    // Chilled & frozen. 'Dairy' keeps its id — only the label widened to name
    // the eggs that were always filed here.
    { id: 'Dairy', name: 'Dairy & Eggs', icon: '🥛', color: '#2196F3', sortOrder: 6, group: 'Chilled & Frozen' },
    { id: 'Cheese', name: 'Cheese', icon: '🧀', color: '#FBC02D', sortOrder: 7, group: 'Chilled & Frozen' },
    { id: 'Deli & Chilled', name: 'Deli & Chilled', icon: '🥓', color: '#AD1457', sortOrder: 8, group: 'Chilled & Frozen' },
    { id: 'Meat', name: 'Meat', icon: '🥩', color: '#F44336', sortOrder: 9, group: 'Chilled & Frozen' },
    { id: 'Fish', name: 'Fish', icon: '🐟', color: '#03A9F4', sortOrder: 10, group: 'Chilled & Frozen' },
    { id: 'Frozen', name: 'Frozen', icon: '❄️', color: '#00BCD4', sortOrder: 11, group: 'Chilled & Frozen' },

    // Cupboard — Pantry was the worst sprawler of the twelve.
    { id: 'Tins & Packets', name: 'Tins & Packets', icon: '🥫', color: '#6D4C41', sortOrder: 12, group: 'Cupboard' },
    { id: 'Pasta & Rice', name: 'Pasta & Rice', icon: '🍝', color: '#EF6C00', sortOrder: 13, group: 'Cupboard' },
    { id: 'Cereals', name: 'Cereals', icon: '🥣', color: '#D84315', sortOrder: 14, group: 'Cupboard' },
    { id: 'Cooking & Condiments', name: 'Cooking & Condiments', icon: '🧂', color: '#827717', sortOrder: 15, group: 'Cupboard' },
    { id: 'Snacks & Sweets', name: 'Snacks & Sweets', icon: '🍫', color: '#5D4037', sortOrder: 16, group: 'Cupboard' },
    { id: 'Pantry', name: 'Pantry', icon: '🫙', color: '#795548', sortOrder: 17, legacy: true, group: 'Cupboard' },

    // Drinks — tea and coffee are rarely anywhere near the soft drinks.
    { id: 'Soft Drinks', name: 'Soft Drinks', icon: '🥤', color: '#7B1FA2', sortOrder: 18, group: 'Drinks' },
    { id: 'Tea & Coffee', name: 'Tea & Coffee', icon: '☕', color: '#4E342E', sortOrder: 19, group: 'Drinks' },
    { id: 'Alcohol', name: 'Alcohol', icon: '🍷', color: '#880E4F', sortOrder: 20, group: 'Drinks' },
    { id: 'Beverages', name: 'Beverages', icon: '🧃', color: '#9C27B0', sortOrder: 21, legacy: true, group: 'Drinks' },

    // Household — cleaning and paper goods are usually distinct aisles.
    { id: 'Cleaning', name: 'Cleaning', icon: '🧹', color: '#00838F', sortOrder: 22, group: 'Household' },
    { id: 'Kitchen & Paper', name: 'Kitchen & Paper', icon: '🧻', color: '#455A64', sortOrder: 23, group: 'Household' },
    { id: 'Household', name: 'Household', icon: '🧽', color: '#607D8B', sortOrder: 24, legacy: true, group: 'Household' },
    { id: 'Personal Care', name: 'Personal Care', icon: '🧴', color: '#E91E63', sortOrder: 25, group: 'Household' },
    { id: 'Medicine', name: 'Medicine', icon: '💊', color: '#FF5722', sortOrder: 26, group: 'Household' },

    // Catch-all for uncategorised items. Has no shelf, so it stays last.
    { id: 'Other', name: 'Other', icon: '📦', color: '#9E9E9E', sortOrder: 27, group: 'Household' },
  ];

  private constructor() {}

  static getInstance(): CategoryService {
    if (!CategoryService.instance) {
      CategoryService.instance = new CategoryService();
    }
    return CategoryService.instance;
  }

  /**
   * Get all available categories, legacy ones included.
   *
   * Callers that order or render existing items want this. completeCategoryOrder
   * depends on it covering every id that can appear in items.category.
   */
  getCategories(): Category[] {
    return [...this.categories];
  }

  /**
   * Get the categories offered when picking one for an item.
   *
   * Excludes retired buckets, so nobody files anything new under 'Produce'
   * now that Fruit, Vegetables and Salad & Herbs exist.
   */
  getPickerCategories(): Category[] {
    return this.categories.filter(cat => !cat.legacy);
  }

  /**
   * Get a category by ID.
   * Accepts any string — item.category comes from Firebase and can hold
   * unknown/legacy values; those return null (call sites already handle it).
   */
  getCategory(id: string | null | undefined): Category | null {
    if (!id) return null;
    return this.categories.find(cat => cat.id === id) || null;
  }
}

export default CategoryService.getInstance();

/**
 * Keyword guess for an item name with no category history (task 248 L3).
 *
 * Receipt names ("Old Mout Cider Kiwi & Lime Bottle 500ml") never match the
 * family's typed names, so the exact-name history gives nothing and the line
 * used to land in "Other". This reads the words instead, in three tiers:
 *
 *   BRAND   a brand that only sells one kind of thing (Walkers, Pampers): decides.
 *   PRODUCT what the thing is (cider, gravy, biscuit): the RIGHTMOST one wins,
 *           as an English product name ends in its noun ("Beef Gravy",
 *           "Chocolate Mousse", "Mince pastry pies").
 *   FLAVOUR fruit and flavour words (lime, strawberry, chocolate): only when
 *           nothing above matched, so "Bananas Loose" is still Fruit.
 *
 * Words match whole (so "tea" never fires inside "steak"), with an optional
 * plural ("biscuits", "potatoes", "berries"). Only picker ids are returned,
 * never a legacy bucket and never 'Other': no guess is null.
 */
type Rule = [CategoryType, string[]];

const BRAND: Rule[] = [
  ['Snacks & Sweets', ['walkers', 'wlkrs', 'pringles', 'doritos', 'quavers', 'wotsits', 'monster munch', 'mcvities', 'movities',
    'cadbury', 'guylian', 'haribo', 'maltesers', 'kitkat', 'twix', 'jaffa', 'oreo', 'foxs']],
  ['Soft Drinks', ['monster energy', 'red bull', 'pepsi', 'coca cola', 'coke', 'fanta', 'sprite', 'tango', 'irn bru', 'lucozade',
    'ribena', 'robinsons', 'oasis', 'capri sun', 'fruit shoot']],
  ['Tea & Coffee', ['costa', 'nescafe', 'kenco', 'pg tips', 'yorkshire tea', 'tetley', 'twinings', 'starbucks']],
  ['Bakery', ['hovis', 'warburtons', 'kingsmill']],
  ['Cooking & Condiments', ['bisto', 'oxo', 'colmans', 'hellmanns']],
  ['Personal Care', ['pampers', 'huggies', 'colgate', 'sensodyne', 'oral b', 'nivea', 'gillette', 'tampax']],
  ['Kitchen & Paper', ['andrex', 'cushelle', 'regina', 'kleenex', 'bacofoil', 'clingfilm']],
  ['Cleaning', ['fairy', 'persil', 'ariel', 'lenor', 'dettol', 'domestos', 'cif', 'vanish',
    'zoflora', 'harpic', 'surf']],
  ['Medicine', ['calpol', 'nurofen', 'lemsip', 'vitabiotics', 'piriton', 'gaviscon', 'rennie', 'strepsils', 'beechams']],
];

const PRODUCT: Rule[] = [
  ['Vegetables', ['potato', 'carrot', 'onion', 'broccoli', 'cauliflower', 'cabbage', 'parsnip', 'swede', 'leek', 'sweetcorn',
    'courgette', 'aubergine', 'pepper', 'mushroom', 'garlic', 'sprout', 'pea', 'green bean', 'butternut', 'beetroot',
    'celery', 'turnip', 'kale', 'veg', 'vegetable', 'stir fry']],
  ['Salad & Herbs', ['lettuce', 'salad', 'rocket', 'spinach', 'cucumber', 'tomato', 'spring onion', 'coriander', 'parsley', 'basil',
    'mint', 'watercress', 'avocado', 'radish']],
  ['Bakery', ['bread', 'loaf', 'roll', 'bap', 'baguette', 'croissant', 'crumpet', 'muffin', 'bagel', 'wrap', 'tortilla', 'pitta',
    'naan', 'brioche', 'pain au chocolat', 'teacake', 'scone', 'doughnut', 'donut', 'pie', 'cake', 'tart', 'pastry', 'sausage roll']],
  ['Dairy', ['milk', 'butter', 'yogurt', 'yoghurt', 'cream', 'egg', 'mousse', 'custard', 'creme fraiche', 'fromage frais',
    'spread', 'flora', 'lurpak', 'trifle', 'rice pudding']],
  ['Cheese', ['cheese', 'cheddar', 'mozzarella', 'brie', 'camembert', 'parmesan', 'feta', 'halloumi', 'stilton', 'edam',
    'red leicester', 'babybel', 'dairylea', 'philadelphia']],
  ['Deli & Chilled', ['ham', 'salami', 'chorizo', 'pepperoni', 'pate', 'hummus', 'houmous', 'coleslaw', 'dip', 'quiche',
    'scotch egg', 'pork pie', 'sandwich', 'fresh pasta', 'ready meal', 'pizza', 'lasagne', 'tofu']],
  ['Meat', ['beef', 'steak', 'mince', 'chicken', 'pork', 'lamb', 'bacon', 'sausage', 'gammon', 'turkey', 'joint', 'burger',
    'meatball', 'chop', 'drumstick', 'thigh', 'wing', 'brisket', 'duck', 'venison', 'roasting', 'frankfurter']],
  ['Fish', ['fish', 'salmon', 'cod', 'haddock', 'tuna', 'prawn', 'mackerel', 'sardine', 'trout', 'seabass', 'sea bass', 'scampi',
    'fish finger', 'crab', 'mussel', 'kipper', 'pollock']],
  ['Frozen', ['frozen', 'ice cream', 'ice lolly', 'lolly', 'chips', 'oven chips', 'yorkshire pudding', 'potato waffle', 'hash brown',
    'aunt bessie', 'birds eye', 'mccain', 'magnum', 'cornetto', 'ice']],
  ['Tins & Packets', ['beans', 'baked beans', 'soup', 'tinned', 'tin', 'chopped tomato', 'tomato puree', 'passata', 'noodle',
    'pot noodle', 'stuffing', 'chickpea', 'lentil', 'kidney bean', 'tuna chunks', 'spaghetti hoops']],
  ['Pasta & Rice', ['pasta', 'spaghetti', 'penne', 'fusilli', 'macaroni', 'tagliatelle', 'linguine', 'rice', 'couscous', 'quinoa',
    'basmati', 'risotto', 'lasagne sheets']],
  ['Cereals', ['cereal', 'cornflakes', 'corn flakes', 'weetabix', 'porridge', 'oats', 'granola', 'muesli', 'shreddies', 'cheerios',
    'rice krispies', 'coco pops', 'bran flakes', 'shredded wheat']],
  ['Cooking & Condiments', ['gravy', 'sauce', 'ketchup', 'mayonnaise', 'mayo', 'mustard', 'vinegar', 'oil', 'olive oil', 'salt',
    'pepper corn', 'stock', 'stock cube', 'spice', 'herbs', 'seasoning', 'flour', 'sugar', 'honey', 'jam', 'marmalade',
    'peanut butter', 'chutney', 'pickle', 'paste', 'curry paste', 'pesto', 'dressing', 'baking powder', 'yeast', 'icing']],
  ['Snacks & Sweets', ['crisps', 'crisp', 'biscuit', 'cookie', 'chocolates', 'chocolate bar', 'sweets', 'sweet', 'snack', 'snack bar',
    'cereal bar', 'popcorn', 'nuts', 'peanuts', 'pretzel', 'jelly', 'mince pie', 'flapjack', 'brownie', 'digestive', 'shortbread',
    'wafer', 'toffee', 'fudge', 'mints', 'gum', 'bar', 'cracker', 'rice cake']],
  ['Soft Drinks', ['juice', 'squash', 'cordial', 'lemonade', 'cola', 'water', 'sparkling water', 'energy drink', 'energy',
    'smoothie', 'milkshake', 'fizzy']],
  ['Tea & Coffee', ['tea', 'coffee', 'latte', 'cappuccino', 'espresso', 'tea bags', 'hot chocolate', 'decaf']],
  ['Alcohol', ['beer', 'lager', 'ale', 'cider', 'wine', 'prosecco', 'champagne', 'gin', 'vodka', 'whisky', 'whiskey', 'rum',
    'brandy', 'stout', 'ipa', 'spirit', 'liqueur']],
  ['Cleaning', ['washing up', 'detergent', 'bleach', 'disinfectant', 'cleaner', 'polish', 'washing powder', 'washing liquid',
    'fabric conditioner', 'dishwasher', 'laundry', 'sponge', 'scourer', 'bin bag', 'bin liner', 'anti bac']],
  ['Kitchen & Paper', ['toilet roll', 'toilet tissue', 'kitchen roll', 'tissue', 'foil', 'cling film', 'baking paper', 'napkin',
    'freezer bag', 'sandwich bag', 'paper plate', 'kitchen towel']],
  ['Personal Care', ['nappy', 'nappies', 'wipes', 'baby wipes', 'shampoo', 'conditioner', 'shower gel', 'soap', 'toothpaste',
    'toothbrush', 'deodorant', 'razor', 'sanitary', 'tampon', 'lotion', 'moisturiser', 'hand wash', 'body wash', 'cotton wool',
    'sun cream', 'lip balm']],
  ['Medicine', ['paracetamol', 'ibuprofen', 'vitamin', 'multivitamin', 'tablet', 'capsule', 'medicine', 'plaster', 'antihistamine',
    'cough', 'cold and flu', 'throat', 'calpol']],
];

const FLAVOUR: Rule[] = [
  ['Fruit', ['apple', 'banana', 'orange', 'pear', 'grape', 'strawberry', 'raspberry', 'blueberry', 'blackberry', 'cherry', 'lemon',
    'lime', 'mango', 'pineapple', 'melon', 'watermelon', 'kiwi', 'peach', 'nectarine', 'plum', 'satsuma', 'clementine',
    'easy peeler', 'tangerine', 'grapefruit', 'apricot', 'berry', 'berries', 'fruit', 'guava', 'passion fruit', 'pomegranate']],
  ['Snacks & Sweets', ['chocolate', 'caramel', 'toffee']],
];

/** Lower case, accents and apostrophes off, everything else non-alphanumeric a space. */
function words(text: string): string[] {
  return text
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** "biscuits" ⊇ "biscuit", "potatoes" ⊇ "potato", "berries" ⊇ "berry". */
function sameWord(token: string, kw: string): boolean {
  return token === kw || token === `${kw}s` || token === `${kw}es`
    || (kw.endsWith('y') && token === `${kw.slice(0, -1)}ies`);
}

/** Index of the last word of the rightmost occurrence of `phrase` in `tokens`, or -1. */
function lastMatch(tokens: string[], phrase: string[]): number {
  for (let end = tokens.length - 1; end >= phrase.length - 1; end--) {
    const start = end - phrase.length + 1;
    let ok = true;
    for (let k = 0; k < phrase.length && ok; k++) {
      // Plural only on the phrase's last word ("baked beans", "fish fingers").
      ok = k === phrase.length - 1 ? sameWord(tokens[start + k], phrase[k]) : tokens[start + k] === phrase[k];
    }
    if (ok) return end;
  }
  return -1;
}

/**
 * Pet products: the picker has no pet category, and their names carry food
 * words ("Dog Food Chicken"), so no guess at all beats a wrong one (task 249).
 */
const PET = ['dog food', 'cat food', 'pet food', 'puppy food', 'kitten food', 'dog treat', 'cat treat', 'dog biscuit',
  'cat litter', 'pedigree', 'whiskas', 'felix', 'sheba', 'dreamies', 'bakers complete'];

const compiled = (rules: Rule[]) => rules.flatMap(([cat, kws]) => kws.map(kw => ({ cat, phrase: words(kw) })));
const TIERS = [compiled(BRAND), compiled(PRODUCT), compiled(FLAVOUR)];
const PET_PHRASES = PET.map(words);

/** Rules, for the test that checks every target is a picker id. */
export const CATEGORY_KEYWORD_RULES: ReadonlyArray<Rule> = [...BRAND, ...PRODUCT, ...FLAVOUR];

export function guessCategoryFromName(name: string | null | undefined): CategoryType | null {
  if (!name) return null;
  const tokens = words(name);
  if (tokens.length === 0) return null;
  if (PET_PHRASES.some(phrase => lastMatch(tokens, phrase) >= 0)) return null;
  for (const [tierIndex, tier] of TIERS.entries()) {
    let best: { cat: CategoryType; end: number; len: number } | null = null;
    for (const { cat, phrase } of tier) {
      const end = lastMatch(tokens, phrase);
      if (end < 0) continue;
      // Brands: first in the name decides (a brand leads the name). Products
      // and flavours: rightmost wins; at the same end, the longer phrase.
      const better = !best
        || (tierIndex === 0 ? end - phrase.length < best.end - best.len
          : end > best.end || (end === best.end && phrase.length > best.len));
      if (better) best = { cat, end, len: phrase.length };
    }
    if (best) return best.cat;
  }
  return null;
}
