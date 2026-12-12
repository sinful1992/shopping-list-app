/**
 * Task 248 L5: a Partial Shop's carried list is named for today, not for the
 * day the first list was made.
 */
jest.mock('react-native-get-random-values', () => ({}));
jest.mock('../UsageTracker', () => ({ __esModule: true, default: {} }));
jest.mock('../CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn(), log: jest.fn() } }));
jest.mock('../SyncEngine', () => ({ __esModule: true, default: { pushChange: jest.fn() } }));
jest.mock('../LocalStorageManager', () => ({ __esModule: true, default: {} }));
jest.mock('@react-native-firebase/storage', () => ({ getStorage: jest.fn(), ref: jest.fn(), deleteObject: jest.fn() }));

import ShoppingListManager, { carriedListName } from '../ShoppingListManager';

const SAT_28_NOV = new Date(2026, 10, 28, 18, 30);
const MON_23_NOV = new Date(2026, 10, 23, 9, 0);

describe('carriedListName', () => {
  it('the live case: a 23 Nov list carried on 28 Nov says so', () => {
    expect(carriedListName('Mon, 23 Nov 2026', SAT_28_NOV)).toBe('Sat, 28 Nov 2026 (from Mon, 23 Nov 2026)');
  });

  it('a second carry keeps the first origin, never nests', () => {
    const once = carriedListName('Mon, 23 Nov 2026', new Date(2026, 10, 24));
    expect(once).toBe('Tue, 24 Nov 2026 (from Mon, 23 Nov 2026)');
    const twice = carriedListName(once, SAT_28_NOV);
    expect(twice).toBe('Sat, 28 Nov 2026 (from Mon, 23 Nov 2026)');
    expect(carriedListName(twice, SAT_28_NOV)).toBe(twice);
    expect(twice.match(/\(from/g)).toHaveLength(1);
  });

  it('a carry on the same day the list was made keeps the plain name', () => {
    expect(carriedListName('Mon, 23 Nov 2026', MON_23_NOV)).toBe('Mon, 23 Nov 2026');
    expect(carriedListName('Mon, 23 Nov 2026 (from Mon, 23 Nov 2026)', MON_23_NOV)).toBe('Mon, 23 Nov 2026');
  });

  it("September's four-letter month ('Sept') is a date name too", () => {
    expect(carriedListName('Wed, 30 Sept 2026', new Date(2026, 9, 2))).toBe('Fri, 2 Oct 2026 (from Wed, 30 Sept 2026)');
  });

  it('across a year end', () => {
    expect(carriedListName('Thu, 31 Dec 2026', new Date(2027, 0, 1))).toBe('Fri, 1 Jan 2027 (from Thu, 31 Dec 2026)');
  });

  it("a name the family typed is left alone", () => {
    for (const name of ['Christmas', 'Big shop (from Mum)', 'Mon, 23 Nov 2026 party', 'Costco run', '23/11/2026']) {
      expect(carriedListName(name, SAT_28_NOV)).toBe(name);
    }
  });

  it('empty, blank or missing names get today', () => {
    expect(carriedListName('', SAT_28_NOV)).toBe('Sat, 28 Nov 2026');
    expect(carriedListName('   ', SAT_28_NOV)).toBe('Sat, 28 Nov 2026');
    expect(carriedListName(undefined as unknown as string, SAT_28_NOV)).toBe('Sat, 28 Nov 2026');
  });

  it('a very long typed name is returned unchanged, quickly', () => {
    const long = `(from ${'x'.repeat(20000)}`;
    const t = Date.now();
    expect(carriedListName(long, SAT_28_NOV)).toBe(long);
    expect(Date.now() - t).toBeLessThan(200);
  });

  it('is on the manager too (contract 3b), defaulting to now', () => {
    expect(ShoppingListManager.carriedListName('Mon, 23 Nov 2026', SAT_28_NOV)).toBe('Sat, 28 Nov 2026 (from Mon, 23 Nov 2026)');
    expect(ShoppingListManager.carriedListName('Mon, 23 Nov 2026')).toMatch(/^\w{3}, \d{1,2} \w{3,4} \d{4}/);
  });
});

describe('Partial Shop uses it', () => {
  it('ListDetailScreen no longer copies the old name onto the carried list', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../screens/lists/ListDetailScreen.tsx'), 'utf8');
    expect(src).not.toMatch(/createList\(list\.name,/);
    expect(src).toMatch(/createList\(ShoppingListManager\.carriedListName\(list\.name\),/);
  });
});
