/**
 * Task 248 L3 / contract 2b: category for a receipt line.
 * Task 250: matched item's category → exact-name history → null. No word guess;
 * a chosen 'Other' is kept. More cases in noGuess250.linus.test.ts.
 */
const mockLSM = { getCategoryHistoryForItem: jest.fn() };
jest.mock('../LocalStorageManager', () => ({ __esModule: true, get default() { return mockLSM; } }));
jest.mock('@react-native-firebase/database', () => ({ getDatabase: () => ({}), ref: jest.fn(), runTransaction: jest.fn() }));

import CategoryHistoryService from '../CategoryHistoryService';

const rec = (category: string, usageCount = 1) => ({ category, usageCount, lastUsedAt: 1 });

beforeEach(() => {
  jest.clearAllMocks();
  mockLSM.getCategoryHistoryForItem.mockResolvedValue([]);
});

describe('suggestReceiptCategory', () => {
  it("uses the matched list item's category first", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Fruit', 9)]);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Milk 4 pints', 'Dairy')).resolves.toBe('Dairy');
    expect(mockLSM.getCategoryHistoryForItem).not.toHaveBeenCalled();
  });

  it("then the family's history for that exact name", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Cheese', 3), rec('Dairy', 1)]);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Milk 4 pints')).resolves.toBe('Cheese');
  });

  it('no guess from the words: a name nobody chose for stays null (task 250)', async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Old Mout Cider Kiwi & Lime Bottle 500ml'))
      .resolves.toBeNull();
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Baking Potatoes 2kg', null)).resolves.toBeNull();
  });

  it("null, not 'Other', when nothing knows the name", async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Xyzzy 2kg')).resolves.toBeNull();
  });

  it("keeps a matched or remembered 'Other': a person chose it (task 250)", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Other', 5)]);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Bananas Loose', 'Other')).resolves.toBe('Other');
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Bananas Loose')).resolves.toBe('Other');
  });

  it('a failing local store gives null, it does not throw or guess', async () => {
    mockLSM.getCategoryHistoryForItem.mockRejectedValue(new Error('db closed'));
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Hovis bread')).resolves.toBeNull();
  });

  it('empty name and empty matched category', async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', '', '')).resolves.toBeNull();
  });
});
