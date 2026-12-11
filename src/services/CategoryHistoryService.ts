import LocalStorageManager from './LocalStorageManager';
import { v4 as uuidv4 } from 'uuid';
import { getDatabase, ref, runTransaction } from '@react-native-firebase/database';
import { guessCategoryFromName } from './CategoryService';

/**
 * CategoryHistoryService
 * Tracks category usage history for items to enable smart suggestions
 * and conflict resolution when items are categorized differently
 */
class CategoryHistoryService {
  /**
   * Record a category usage when an item is checked/purchased
   * Uses upsert pattern: increment count if exists, create if new
   */
  async recordCategoryUsage(
    familyGroupId: string,
    itemName: string,
    category: string | null
  ): Promise<void> {
    if (!category) return; // Don't track items without categories

    const normalized = itemName.toLowerCase().trim();
    if (!normalized) return; // an empty name has no Firebase key

    try {
      // Find existing record
      const existingRecords = await LocalStorageManager.getCategoryHistoryForItem(
        familyGroupId,
        normalized
      );

      const existing = existingRecords.find((record) => record.category === category);

      if (existing) {
        // Increment usage count
        await LocalStorageManager.updateCategoryHistory(existing.id, {
          usageCount: existing.usageCount + 1,
          lastUsedAt: Date.now(),
        });
      } else {
        // Create new record
        await LocalStorageManager.saveCategoryHistory({
          id: uuidv4(),
          familyGroupId,
          itemNameNormalized: normalized,
          category,
          usageCount: 1,
          lastUsedAt: Date.now(),
          createdAt: Date.now(),
        });
      }

      // Sync to Firebase
      await this.syncCategoryToFirebase(familyGroupId, normalized, category);
    } catch {
      // Don't throw - this is a background operation that shouldn't break the main flow
    }
  }

  /**
   * Sync category usage to Firebase
   * Uses atomic transaction to increment usage count across devices
   */
  private async syncCategoryToFirebase(
    familyGroupId: string,
    itemNameNormalized: string,
    category: string
  ): Promise<void> {
    try {
      const itemHash = this.hashItemName(itemNameNormalized);
      const categoryRef = ref(getDatabase(),
        `/familyGroups/${familyGroupId}/categoryHistory/${itemHash}/${category}`
      );

      // Atomic increment transaction
      // No `category` in the data: it is the node key, and readers take it
      // from there (4c98fde). createdAt is kept, as the rule needs a number.
      await runTransaction(categoryRef, (current) => {
        if (current === null) {
          return {
            usageCount: 1,
            lastUsedAt: Date.now(),
            createdAt: Date.now(),
          };
        }
        return {
          ...current,
          usageCount: (current.usageCount || 0) + 1,
          lastUsedAt: Date.now(),
          createdAt: typeof current.createdAt === 'number' ? current.createdAt : Date.now(),
        };
      });
    } catch {
      // Don't throw - offline changes will be synced when connection is restored
    }
  }

  /**
   * Hash item name for Firebase key safety
   * Replaces characters that are invalid in Firebase keys
   */
  private hashItemName(name: string): string {
    // '/' too: it is a path separator, so "bread/rolls" wrote a node two
    // levels deep that every phone then read as item "bread" with a category
    // "rolls". '_' reads back as '.' on every app version.
    return name.replace(/[.#$[\]/]/g, '_');
  }

  /**
   * Get all known categories for an item name
   * Returns sorted by usage frequency (most used first)
   */
  async getCategoriesForItem(
    familyGroupId: string,
    itemName: string
  ): Promise<Array<{ category: string; usageCount: number; lastUsedAt: number }>> {
    const normalized = itemName.toLowerCase().trim();

    try {
      const records = await LocalStorageManager.getCategoryHistoryForItem(
        familyGroupId,
        normalized
      );

      // Deduplicate by category, keeping highest usageCount for each
      const uniqueCategories = new Map<string, { category: string; usageCount: number; lastUsedAt: number }>();
      records.forEach((r) => {
        const existing = uniqueCategories.get(r.category);
        if (!existing || r.usageCount > existing.usageCount) {
          uniqueCategories.set(r.category, {
            category: r.category,
            usageCount: r.usageCount,
            lastUsedAt: r.lastUsedAt,
          });
        }
      });

      // Sort by usage count (descending), then by recency
      return Array.from(uniqueCategories.values())
        .sort((a, b) => {
          if (a.usageCount !== b.usageCount) {
            return b.usageCount - a.usageCount;
          }
          return b.lastUsedAt - a.lastUsedAt;
        });
    } catch {
      return [];
    }
  }

  /**
   * Get most commonly used category for an item
   */
  async getSuggestedCategory(
    familyGroupId: string,
    itemName: string
  ): Promise<string | null> {
    const categories = await this.getCategoriesForItem(familyGroupId, itemName);
    return categories.length > 0 ? categories[0].category : null;
  }

  /**
   * Category for an item added from a receipt (task 248 L3): the matched list
   * item's category, then the family's history for that exact name, then a
   * guess from the name's words. null when none of them knows.
   *
   * Never 'Other': receipt items are checked on Apply, which records their
   * category into the family's history (ItemManager.recordPurchase), and a
   * stored 'Other' would then win the history step for that name for good.
   * For the same reason a history of only 'Other' is passed over here.
   */
  async suggestReceiptCategory(
    familyGroupId: string,
    name: string,
    matchedCategory?: string | null
  ): Promise<string | null> {
    if (matchedCategory && matchedCategory !== 'Other') return matchedCategory;
    let history: string | null = null;
    try {
      history = await this.getSuggestedCategory(familyGroupId, name);
    } catch {
      history = null;
    }
    if (history && history !== 'Other') return history;
    return guessCategoryFromName(name);
  }
}

export default new CategoryHistoryService();
