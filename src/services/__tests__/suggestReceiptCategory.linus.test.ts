/**
 * Task 248 L3 / contract 2b: category for a receipt line.
 * matched item's category → exact-name history → word guess → null (never 'Other').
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

  it('then a guess from the words (the case that was null on 1.56.26)', async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Old Mout Cider Kiwi & Lime Bottle 500ml'))
      .resolves.toBe('Alcohol');
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Baking Potatoes 2kg', null)).resolves.toBe('Vegetables');
  });

  it("null, not 'Other', when nothing knows the name", async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Xyzzy 2kg')).resolves.toBeNull();
  });

  it("passes over a matched or remembered 'Other' so it can't pin the name", async () => {
    mockLSM.getCategoryHistoryForItem.mockResolvedValue([rec('Other', 5)]);
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Bananas Loose', 'Other')).resolves.toBe('Fruit');
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Xyzzy', 'Other')).resolves.toBeNull();
  });

  it('a failing local store falls through to the guess, it does not throw', async () => {
    mockLSM.getCategoryHistoryForItem.mockRejectedValue(new Error('db closed'));
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', 'Hovis bread')).resolves.toBe('Bakery');
  });

  it('empty name and empty matched category', async () => {
    await expect(CategoryHistoryService.suggestReceiptCategory('fam', '', '')).resolves.toBeNull();
  });
});
