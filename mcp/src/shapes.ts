// Firebase RTDB payloads for the shopping-list app, as the app itself writes and reads them:
//   lists: ShoppingListManager.createList → familyGroups/<g>/lists/<id>   (read by mapFirebaseList)
//   items: ItemManager.addItem          → familyGroups/<g>/items/<id>   (read by mapFirebaseItem)
// and as database.rules.json lists/$listId + items/$itemId .validate accept them.
//
// How an ItemInput lands in the app (the card renders these fields, AnimatedItemCard.tsx):
//   quantity  → unitQty (the "×N" counter). Whole number 1-99, default 1. `quantity` (legacy text) stays null.
//   unit      → a size the app knows ("500g", "1.5 L", "330ml", "1kg") becomes measurementValue + measurementUnit
//               (the size badge; units g, kg, ml, L only). Any other unit ("pack", "each") is added to the name.
//   note      → "name (note)": the app has no notes field.
//   price     → price of ONE unit; the app multiplies by unitQty.
//   category  → one of CATEGORIES (CategoryService ids, legacy ones left out) or null ("Uncategorised").
// Pure: no I/O. Ids come from newId() unless given.

import { randomUUID } from 'node:crypto';

export const CATEGORIES = [
  'Fruit', 'Vegetables', 'Salad & Herbs', 'Bakery', 'Dairy', 'Cheese', 'Deli & Chilled',
  'Meat', 'Fish', 'Frozen', 'Tins & Packets', 'Pasta & Rice', 'Cereals',
  'Cooking & Condiments', 'Snacks & Sweets', 'Soft Drinks', 'Tea & Coffee', 'Alcohol',
  'Cleaning', 'Kitchen & Paper', 'Personal Care', 'Medicine', 'Other',
] as const;

export const UNITS = ['g', 'kg', 'ml', 'L'] as const;
type Unit = (typeof UNITS)[number];

export const MAX_NAME = 100;
export const MAX_LIST_NAME = 100;
export const MAX_NOTE = 60;
export const MAX_QTY = 99;

export interface FbList {
  id: string; name: string; familyGroupId: string; createdBy: string; createdAt: number;
  status: 'active'; completedAt: null; completedBy: null; receiptUrl: null; receiptData: null;
  isLocked: false; lockedBy: null; lockedByName: null; lockedByRole: null; lockedAt: null;
  budget: null; totalAmount: null; merchantName: null; purchaseDate: null; currency: null;
  archived: false;
}

export interface FbItem {
  id: string; listId: string; name: string; quantity: string | null; price: number | null;
  checked: false; createdBy: string; createdAt: number; updatedAt: number;
  category: string | null; sortOrder: number | null; unitQty: number | null;
  measurementUnit: string | null; measurementValue: number | null; isUrgent: false;
}

export interface ItemInput {
  name: string;
  quantity?: string | number | null;
  unit?: string | null;
  note?: string | null;
  category?: string | null;
  price?: number | null;
}

/** Bad input. The message is safe to show to the caller. */
export class ShapeError extends Error {
  constructor(message: string) { super(message); this.name = 'ShapeError'; }
}

// A leading store name ("Tesco Carrots", "Sainsbury's Milk"): the list is for a shop already, so the item is
// just "Carrots" (USER #16428). Same words as the app's src/utils/stripRetailer.ts, minus the till-only
// abbreviations (js, cp, morr) that would eat real typed names. Brands stay ("Lee Kum Kee", "Saxa").
const RETAILER_PREFIX = new RegExp(
  '^\\s*(?:' +
    [
      'essential\\s+waitrose',
      'marks\\s*(?:&|and)\\s*spencer',
      'm\\s*&\\s*s',
      'sainsbury[\'’]?s?',
      'tesco[\'’]?s?',
      'co-operative',
      'co[\\s-]?op',
      'one\\s+stop',
      'asda', 'aldi', 'lidl', 'morrisons', 'waitrose', 'iceland',
      'spar', 'nisa', 'costco', 'booths', 'budgens', 'londis',
    ].join('|') +
    ")(?:['’]s)?(?![a-z0-9&\\u00C0-\\u024F])[\\s\\-–:,.]*",
  'i',
);

/** The name without a leading store name; a name that is only a store name is kept as it is. */
export function stripRetailer(name: string): string {
  const trimmed = name.trim();
  const rest = trimmed.replace(RETAILER_PREFIX, '').trim();
  return rest.length > 0 ? rest : trimmed;
}

/**
 * The name without a trailing shop selling word: "Red Peppers Each" → "Red Peppers", "Leeks Loose" → "Leeks"
 * (USER #16442: "2x red peppers each" reads badly). Only a last word "each" or "loose" goes; "Loose Leaf Tea"
 * and pack words ("4 Pack", "Twin Pack") stay, and a name that is only that word is kept.
 */
export function stripSellingWord(name: string): string {
  const trimmed = name.trim();
  const rest = trimmed.replace(/[\s,\-–]+(?:each|loose)\.?$/i, '').trim();
  return rest.length > 0 ? rest : trimmed;
}

export function newId(): string {
  return randomUUID();
}

// Control characters out, runs of whitespace to one space (the app's sanitizers do the same).
function cleanText(s: unknown, field: string, max: number): string {
  if (typeof s !== 'string') throw new ShapeError(`${field} must be text`);
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) throw new ShapeError(`${field} is empty`);
  if ([...t].length > max) throw new ShapeError(`${field} is longer than ${max} characters`);
  return t;
}

function checkId(id: string, field: string): string {
  // RTDB keys cannot hold . # $ [ ] / or control characters.
  if (typeof id !== 'string' || !id || id.length > 128 || /[.#$[\]/\u0000-\u001f\u007f]/.test(id)) {
    throw new ShapeError(`${field} is not a valid id`);
  }
  return id;
}

function checkNow(now: number): number {
  if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) throw new ShapeError('bad timestamp');
  return now;
}

export function buildList(name: string, uid: string, groupId: string, now: number, id: string = newId()): FbList {
  return {
    id: checkId(id, 'list id'),
    name: cleanText(name, 'list name', MAX_LIST_NAME),
    familyGroupId: checkId(groupId, 'family group'),
    createdBy: checkId(uid, 'user'),
    createdAt: checkNow(now),
    status: 'active',
    completedAt: null,
    completedBy: null,
    receiptUrl: null,
    receiptData: null,
    isLocked: false,
    lockedBy: null,
    lockedByName: null,
    lockedByRole: null,
    lockedAt: null,
    budget: null,
    totalAmount: null,
    merchantName: null,
    purchaseDate: null,
    currency: null,
    archived: false,
  };
}

const UNIT_ALIASES: Record<string, Unit> = {
  g: 'g', gram: 'g', grams: 'g', gr: 'g',
  kg: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg',
  ml: 'ml', millilitre: 'ml', millilitres: 'ml', milliliter: 'ml', milliliters: 'ml',
  l: 'L', litre: 'L', litres: 'L', liter: 'L', liters: 'L', ltr: 'L',
};

/** "500g", "1.5 L", "330 ml" → { value, unit }; anything else → null. */
export function parseSize(text: string): { value: number; unit: Unit } | null {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)\s*$/.exec(text);
  if (!m) return null;
  const unit = UNIT_ALIASES[m[2].toLowerCase()];
  const value = Number(m[1].replace(',', '.'));
  if (!unit || !Number.isFinite(value) || value <= 0 || value > 100000) return null;
  return { value, unit };
}

function parseQuantity(q: ItemInput['quantity']): number {
  if (q == null || q === '') return 1;
  const n = typeof q === 'number' ? q : /^\s*\d+\s*$/.test(q) ? Number(q) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_QTY) throw new ShapeError(`quantity must be a whole number from 1 to ${MAX_QTY}`);
  return n;
}

export function buildItem(input: ItemInput, listId: string, uid: string, sortOrder: number, now: number,
                          id: string = newId()): FbItem {
  if (!input || typeof input !== 'object') throw new ShapeError('item must be an object');
  let name = stripSellingWord(stripRetailer(cleanText(input.name, 'item name', MAX_NAME)));
  const unitQty = parseQuantity(input.quantity);

  let measurementValue: number | null = null;
  let measurementUnit: string | null = null;
  if (input.unit != null && input.unit !== '') {
    const unitText = cleanText(input.unit, 'unit', 30);
    const size = parseSize(unitText);
    if (size) {
      measurementValue = size.value;
      measurementUnit = size.unit;
    } else {
      name = `${name} ${unitText}`;
    }
  }
  if (input.note != null && input.note !== '') {
    name = `${name} (${cleanText(input.note, 'note', MAX_NOTE)})`;
  }
  if ([...name].length > MAX_NAME) throw new ShapeError(`item name with unit and note is longer than ${MAX_NAME} characters`);

  let price: number | null = null;
  if (input.price != null) {
    if (typeof input.price !== 'number' || !Number.isFinite(input.price) || input.price < 0 || input.price > 10000) {
      throw new ShapeError('price must be a number from 0 to 10000');
    }
    price = Math.round(input.price * 100) / 100;
  }

  let category: string | null = null;
  if (input.category != null && input.category !== '') {
    const c = CATEGORIES.find(k => k.toLowerCase() === String(input.category).trim().toLowerCase());
    if (!c) throw new ShapeError(`unknown category "${String(input.category).slice(0, 40)}"; use one of: ${CATEGORIES.join(', ')}`);
    category = c;
  }

  if (typeof sortOrder !== 'number' || !Number.isFinite(sortOrder)) throw new ShapeError('bad sort order');

  return {
    id: checkId(id, 'item id'),
    listId: checkId(listId, 'list id'),
    name,
    quantity: null,
    price,
    checked: false,
    createdBy: checkId(uid, 'user'),
    createdAt: checkNow(now),
    updatedAt: now,
    category,
    sortOrder,
    unitQty,
    measurementUnit,
    measurementValue,
    isUrgent: false,
  };
}

/**
 * What the app writes to delete a list (ShoppingListManager.deleteList): status 'deleted' on the list, items
 * left alone; every phone's listener then drops the list. Paths are relative to familyGroups/<g>.
 */
export function deleteListPatch(list: FbList | Record<string, unknown>, uid: string, now: number): Record<string, unknown> {
  checkId(uid, 'user');
  checkNow(now);
  const id = (list as { id?: unknown })?.id;
  if (typeof id !== 'string') throw new ShapeError('list has no id');
  return { [`lists/${checkId(id, 'list id')}/status`]: 'deleted' };
}

const SECTION_CATEGORY: Array<[RegExp, string]> = [
  [/^MEAT\b/, 'Meat'],
  [/^FISH\b/, 'Fish'],
  [/^CUPBOARD\b|^TINS\b/, 'Tins & Packets'],
  [/^FRUIT\b|^VEG/, 'Vegetables'],
  [/^SALAD\b/, 'Salad & Herbs'],
  [/^FROZEN\b|^FREEZER\b/, 'Frozen'],
  [/^BAKERY\b|^BREAD\b/, 'Bakery'],
  [/^FRIDGE\b|^DAIRY\b|^CHILLED\b/, 'Dairy'],
  [/^SAUCES\b|^SPICES\b|^CONDIMENTS\b/, 'Cooking & Condiments'],
  [/^DRINKS\b/, 'Soft Drinks'],
  [/^HOUSEHOLD\b|^CLEANING\b/, 'Cleaning'],
];

/** Category for a section heading of a task 218 style list ("FRUIT & VEG", "SAUCES, SPICES & BASICS (…)"). */
export function sectionToCategory(section: string): string | null {
  if (typeof section !== 'string') return null;
  const h = section.replace(/\(.*$/, '').trim().toUpperCase();
  for (const [re, c] of SECTION_CATEGORY) if (re.test(h)) return c;
  return null;
}

/** True for a section heading line: upper case before any "(…)" remark. */
export function isSectionLine(line: string): boolean {
  const head = line.replace(/\(.*$/, '').trim();
  return !!head && !head.startsWith('[') && head === head.toUpperCase() && /[A-Z]/.test(head);
}

/**
 * One item line of a task 218 style list → ItemInput; any other line (blank, title, heading) → null.
 *   "[ ] 2 x Tesco Coconut Milk 400ml  £1.50"               → quantity 2, unit "400ml", price 0.75
 *   "[ ] Tesco Mayonnaise 450ml  £0.86  (skip if you have it)" → note "skip if you have it"
 *   "- Milk", "* 2 x Eggs", "Bread" are NOT item lines here: only "[ ]" / "[x]" checkbox lines are.
 * The £ figure is the LINE total; price is per unit. `section` is the heading the line sits under.
 */
export function parseShoppingLine(line: string, section?: string | null): ItemInput | null {
  if (typeof line !== 'string') return null;
  const m = /^\s*\[[ xX]?\]\s*(.+?)\s*$/.exec(line);
  if (!m) return null;
  let rest = m[1];

  // Every "(…)" remark after the £ price is a note: "£0.86  (skip if you have it) (or own brand)".
  const notes: string[] = [];
  for (;;) {
    const noteM = /\s*\(([^()]*)\)\s*$/.exec(rest);
    if (!noteM || !/£\s*\d/.test(rest.slice(0, noteM.index))) break;
    if (noteM[1].trim()) notes.unshift(noteM[1].trim());
    rest = rest.slice(0, noteM.index);
  }
  const note = notes.length ? notes.join('; ') : null;

  let lineTotal: number | null = null;
  const priceM = /(?:^|\s+)£\s*(\d+(?:\.\d{1,2})?)\s*$/.exec(rest);
  if (priceM) {
    lineTotal = Number(priceM[1]);
    rest = rest.slice(0, priceM.index);
  }

  let quantity = 1;
  // A count with no name ("2 x  £3") is not an item. A count over MAX_QTY is kept, so buildItem refuses it
  // with a reason instead of the line becoming an item called "100 x Eggs".
  if (/^\d+\s*[xX×]$/.test(rest)) return null;
  const qtyM = /^(\d+)\s*[xX×]\s+(.+)$/.exec(rest);
  if (qtyM) {
    quantity = Number(qtyM[1]);
    rest = qtyM[2];
  }

  // The last "<number><unit>" word is the pack size ("1kg", "454g", "400ml", "1L"); it leaves the name.
  let unit: string | null = null;
  const sizeM = /^(.*\S)\s+(\d+(?:\.\d+)?\s*(?:kg|g|ml|l))\b(.*)$/i.exec(rest);
  if (sizeM && parseSize(sizeM[2])) {
    unit = sizeM[2].replace(/\s+/g, '');
    rest = `${sizeM[1]}${sizeM[3]}`;
  }

  const name = rest.replace(/\s+/g, ' ').trim();
  if (!name || quantity < 1) return null;
  const price = lineTotal != null ? Math.round((lineTotal / quantity) * 100) / 100 : null;
  return { name, quantity, unit, price, category: section ? sectionToCategory(section) : null, note };
}

/** Every item line of a task 218 style text, each with the category of the heading above it. */
export function parseShoppingText(text: string): ItemInput[] {
  const out: ItemInput[] = [];
  let section: string | null = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const item = parseShoppingLine(raw, section);
    if (item) out.push(item);
    else if (isSectionLine(raw)) section = raw.trim();
  }
  return out;
}
