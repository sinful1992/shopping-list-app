import LocalStorageManager from './LocalStorageManager';
import { v4 as uuidv4 } from 'uuid';
import { getDatabase, ref, runTransaction } from '@react-native-firebase/database';
import CategoryService from './CategoryService';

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
    category: string | null,
    /** The count is raised to at least this (a person's pick, task 250). */
    minUsageCount = 0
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
          usageCount: Math.max(existing.usageCount + 1, minUsageCount),
          lastUsedAt: Date.now(),
        });
      } else {
        // Create new record
        await LocalStorageManager.saveCategoryHistory({
          id: uuidv4(),
          familyGroupId,
          itemNameNormalized: normalized,
          category,
          usageCount: Math.max(1, minUsageCount),
          lastUsedAt: Date.now(),
          createdAt: Date.now(),
        });
      }

      // Sync to Firebase
      await this.syncCategoryToFirebase(familyGroupId, normalized, category, minUsageCount);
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
    category: string,
    minUsageCount = 0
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
            usageCount: Math.max(1, minUsageCount),
            lastUsedAt: Date.now(),
            createdAt: Date.now(),
          };
        }
        return {
          ...current,
          usageCount: Math.max((current.usageCount || 0) + 1, minUsageCount),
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
   * Category for an item added from a receipt: only a category a person chose.
   * The matched list item's category, then the family's history for that exact
   * name, else null ("not categorised").
   *
   * Task 250: no guess from the name's words. Receipt items are checked on
   * Apply, which records their category into the family's history
   * (ItemManager.recordPurchase), so a guess saved here became "chosen" for
   * that name for good. 'Other' is a category a person can pick, so a matched
   * or remembered 'Other' is kept.
   */
  async suggestReceiptCategory(
    familyGroupId: string,
    name: string,
    matchedCategory?: string | null
  ): Promise<string | null> {
    if (matchedCategory && matchedCategory.trim()) return matchedCategory;
    if (!name || !name.trim()) return null;
    try {
      return await this.getSuggestedCategory(familyGroupId, name);
    } catch {
      return null;
    }
  }

  /**
   * A person picked `category` for `name` (Analytics "not categorised · tap to
   * set"): remember it for that name, then put it on the given bought items
   * that still have no category. An item that has a category is never
   * overwritten. Returns how many items changed.
   *
   * Throws, writing nothing, on an empty name or a category the picker does
   * not offer ('Other' is offered).
   */
  async setCategoryForName(
    familyGroupId: string,
    name: string,
    category: string,
    itemIds: string[]
  ): Promise<number> {
    if (!name || !name.trim()) throw new Error('Item name is required');
    if (!CategoryService.getPickerCategories().some((c) => c.id === category)) {
      throw new Error(`Unknown category: ${category}`);
    }

    // A pick outranks whatever the name had before, an old saved guess
    // included: it gets one use more than any other category for that name,
    // so the next receipt with this name gets it at once.
    let others = 0;
    try {
      const history = await LocalStorageManager.getCategoryHistoryForItem(familyGroupId, name.toLowerCase().trim());
      for (const r of history) {
        if (r.category !== category && r.usageCount > others) others = r.usageCount;
      }
    } catch {
      others = 0;
    }
    await this.recordCategoryUsage(familyGroupId, name, category, others + 1);

    const ids = Array.from(new Set(itemIds || []));
    const current = await Promise.all(ids.map((id) => LocalStorageManager.getItem(id)));
    const updates = current
      .filter((item): item is NonNullable<typeof item> => !!item && !(item.category && item.category.trim()))
      .map((item) => ({ id: item.id, updates: { category } }));
    if (updates.length === 0) return 0;

    // Lazy: ItemManager imports this service.
    const ItemManager = require('./ItemManager').default;
    const changed = await ItemManager.updateItemsBatch(updates);
    return Array.isArray(changed) ? changed.length : updates.length;
  }
}

export default new CategoryHistoryService();
