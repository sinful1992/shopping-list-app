import 'react-native-get-random-values';
import { v4 as uuidv4 } from 'uuid';
import { ShoppingList, Unsubscribe, User, ReceiptData } from '../models/types';
import LocalStorageManager from './LocalStorageManager';
import SyncEngine from './SyncEngine';
import UsageTracker from './UsageTracker';
import { sanitizeListName, sanitizeStoreName } from '../utils/sanitize';
import CrashReporting from './CrashReporting';
import { getStorage, ref as storageRef, deleteObject } from '@react-native-firebase/storage';
import { isReceiptStoragePath } from '../utils/uri';
import { formatDateLong } from '../utils/date';

/**
 * ShoppingListManager
 * Creates, reads, updates, and deletes shopping lists
 * Implements Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7
 */
class ShoppingListManager {
  /** See the exported carriedListName (contract 3b). */
  carriedListName(oldName: string, now?: Date): string {
    return carriedListName(oldName, now);
  }

  /**
   * Create new shopping list
   * Implements Req 2.1, 2.2
   * Sprint 2: Enforces list creation limits based on subscription tier
   */
  async createList(name: string, userId: string, familyGroupId: string, user: User): Promise<ShoppingList> {
    // Check if user can create a list based on their subscription tier
    const permission = await UsageTracker.canCreateList(user);
    if (!permission.allowed) {
      throw new Error(permission.reason || 'Cannot create list');
    }

    const sanitizedName = sanitizeListName(name);
    if (!sanitizedName) {
      throw new Error('List name is required');
    }

    const list: ShoppingList = {
      id: uuidv4(),
      name: sanitizedName,
      familyGroupId,
      createdBy: userId,
      createdAt: Date.now(),
      status: 'active',
      completedAt: null,
      completedBy: null,
      receiptUrl: null,
      receiptData: null,
      syncStatus: 'pending',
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
    };

    // Save locally first (offline-first)
    await LocalStorageManager.saveList(list);

    // Usage counter: display only, never waited on (offline it would never finish)
    UsageTracker.incrementListCounter(userId);

    // Trigger sync
    await SyncEngine.pushChange('list', list.id, 'create', list);

    return list;
  }

  /**
   * Create list with optimistic local-first approach
   * Saves to local DB immediately for instant UI, runs Firebase in background
   * @param id - Optional pre-generated ID (for optimistic UI consistency)
   */
  async createListOptimistic(
    name: string,
    userId: string,
    familyGroupId: string,
    user: User,
    id?: string
  ): Promise<ShoppingList> {
    const sanitizedName = sanitizeListName(name);
    if (!sanitizedName) {
      throw new Error('List name is required');
    }

    const list: ShoppingList = {
      id: id || uuidv4(),
      name: sanitizedName,
      familyGroupId,
      createdBy: userId,
      createdAt: Date.now(),
      status: 'active',
      completedAt: null,
      completedBy: null,
      receiptUrl: null,
      receiptData: null,
      syncStatus: 'pending',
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
    };

    // Save locally FIRST for instant UI update via WatermelonDB observer
    await LocalStorageManager.saveList(list);

    // Run Firebase operations in background (fire-and-forget)
    this.performBackgroundCreationTasks(userId, user, list.id).catch(err => CrashReporting.recordError(err as Error, 'ShoppingListManager createList background tasks'));

    return list;
  }

  /**
   * Background tasks for list creation (usage tracking and sync)
   */
  private async performBackgroundCreationTasks(
    userId: string,
    user: User,
    listId: string
  ): Promise<void> {
    try {
      // Check usage limits (informational - list already created locally)
      await UsageTracker.canCreateList(user);

      // Increment counter (fire and forget)
      UsageTracker.incrementListCounter(userId);

      // Sync to Firebase
      await SyncEngine.pushChange('list', listId, 'create');
    } catch (err) {
      CrashReporting.recordError(err as Error, 'ShoppingListManager performBackgroundCreationTasks');
    }
  }

  /**
   * Get all lists for family group (active and completed, sorted by creation date)
   * Implements Req 2.3
   */
  async getAllLists(familyGroupId: string): Promise<ShoppingList[]> {
    const lists = await LocalStorageManager.getAllLists(familyGroupId);
    // Sort by creation date, newest first
    return lists.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Get all active lists for family group
   * Implements Req 2.3
   */
  async getAllActiveLists(familyGroupId: string): Promise<ShoppingList[]> {
    return await LocalStorageManager.getActiveLists(familyGroupId);
  }

  /**
   * Get list by ID
   * Implements Req 2.4
   */
  async getListById(listId: string): Promise<ShoppingList | null> {
    return await LocalStorageManager.getList(listId);
  }

  /**
   * Update list properties
   * Implements Req 2.5, 2.2
   */
  async updateList(listId: string, updates: Partial<ShoppingList>): Promise<ShoppingList> {
    const list = await LocalStorageManager.updateList(listId, {
      ...updates,
      syncStatus: 'pending',
    });

    // Trigger sync in background (fire-and-forget for instant local updates)
    SyncEngine.pushChange('list', listId, 'update', list).catch(err => CrashReporting.recordError(err as Error, 'ShoppingListManager updateList sync'));

    return list;
  }

  /**
   * Update list name
   * Implements Req 2.5, 2.2
   */
  async updateListName(listId: string, newName: string): Promise<ShoppingList> {
    const sanitizedName = sanitizeListName(newName);
    if (!sanitizedName) {
      throw new Error('List name is required');
    }
    return this.updateList(listId, { name: sanitizedName });
  }

  /**
   * Update list store name
   * Implements Sprint 6: Store tracking
   */
  async updateListStoreName(listId: string, storeName: string): Promise<ShoppingList> {
    const sanitizedStoreName = sanitizeStoreName(storeName);
    return this.updateList(listId, { storeName: sanitizedStoreName || null, layoutApplied: false });
  }

  /**
   * Delete list (soft delete)
   * Implements Req 2.6, 2.2
   *
   * Soft delete only: updateList() marks status='deleted' locally and pushes an
   * 'update' op that set()s the node in Firebase with status='deleted' (node kept),
   * mirroring how completing a list works. We must NOT additionally push a
   * 'delete' op — that hard-removes the Firebase node, which orphans devices that
   * were offline at delete time: their cold-start load is upsert-only and cannot
   * prune a locally-present list that is absent from the snapshot, leaving a stale
   * "active" ghost. Keeping the tombstone lets every device reconcile on next load.
   */
  async deleteList(listId: string): Promise<void> {
    const list = await this.updateList(listId, {
      status: 'deleted',
    });
    // A deleted list is never restored, so its uploaded receipt image would
    // only sit in the bucket. Straight to Storage rather than through
    // ImageStorageManager, which imports this module.
    if (isReceiptStoragePath(list?.receiptUrl)) {
      deleteObject(storageRef(getStorage(), list.receiptUrl)).catch((err: any) => {
        if (err?.code !== 'storage/object-not-found') {
          CrashReporting.recordError(err as Error, 'ShoppingListManager.deleteList receipt image');
        }
      });
    }
  }

  /**
   * Lock list for shopping (prevents others from editing)
   */
  async lockListForShopping(
    listId: string,
    userId: string,
    userName: string | null,
    userRole: string | null
  ): Promise<ShoppingList> {
    return this.updateList(listId, {
      isLocked: true,
      lockedBy: userId,
      lockedByName: userName,
      lockedByRole: userRole as any,
      lockedAt: Date.now(),
    });
  }

  /**
   * Finish a trip from its scanned receipt. The scan already wrote the
   * receipt, total, store and date at confirm time, so unlike
   * completeShoppingFast this leaves them alone; it also releases a
   * shopping-mode lock the shopper may still hold.
   */
  async completeFromReceipt(
    listId: string,
    userId: string,
    uncheckedItemsCount: number
  ): Promise<ShoppingList> {
    return this.updateList(listId, {
      status: 'completed',
      completedAt: Date.now(),
      completedBy: userId,
      uncheckedItemsCount,
      isLocked: false,
      lockedBy: null,
      lockedByName: null,
      lockedByRole: null,
      lockedAt: null,
    });
  }

  /**
   * Fast completion using pre-calculated total (avoids re-fetching items)
   * Used by UI when running total is already known
   */
  async completeShoppingFast(
    listId: string,
    userId: string,
    preCalculatedTotal: number,
    storeName: string | null,
    uncheckedItemsCount?: number | null
  ): Promise<ShoppingList> {
    const receiptData: ReceiptData | null =
      preCalculatedTotal > 0
        ? {
            subtotal: null,
            lineItems: [],
            discounts: [],
            totalDiscount: null,
            vatBreakdown: [],
            store: null,
            extractedAt: Date.now(),
            confidence: 1,
          }
        : null;

    const updatedList = await this.updateList(listId, {
      status: 'completed',
      completedAt: Date.now(),
      completedBy: userId,
      isLocked: false,
      lockedBy: null,
      lockedByName: null,
      lockedByRole: null,
      lockedAt: null,
      totalAmount: preCalculatedTotal,
      currency: '£',
      merchantName: storeName,
      purchaseDate: null,
      ...(receiptData && { receiptData }),
      ...(uncheckedItemsCount != null && { uncheckedItemsCount }),
    });

    return updatedList;
  }

  /**
   * Check if list is locked and if lock is still valid (< 2 hours)
   */
  async isListLockedForUser(listId: string, userId: string): Promise<boolean> {
    const list = await this.getListById(listId);
    if (!list || !list.isLocked) return false;

    // If locked by current user, not locked for them
    if (list.lockedBy === userId) return false;

    // Check if lock is expired (2 hours = 7200000 ms)
    const TWO_HOURS = 2 * 60 * 60 * 1000;
    if (list.lockedAt && Date.now() - list.lockedAt > TWO_HOURS) {
      // Auto-unlock expired lock
      await this.updateList(listId, {
        isLocked: false,
        lockedBy: null,
        lockedByName: null,
        lockedByRole: null,
        lockedAt: null,
      });
      return false;
    }

    return true;
  }

  /**
   * Subscribe to list changes for real-time updates using WatermelonDB observers
   * Implements Req 4.4
   */
  subscribeToListChanges(
    familyGroupId: string,
    callback: (lists: ShoppingList[]) => void
  ): Unsubscribe {
    // Use WatermelonDB observers for true real-time updates (no polling!)
    // Active lists only, filtered in the DB; completed ones live in History.
    return LocalStorageManager.observeActiveLists(familyGroupId, (lists) => {
      callback([...lists].sort((a, b) => b.createdAt - a.createdAt));
    });
  }

  /**
   * Subscribe to a specific list for real-time updates using WatermelonDB observers
   */
  subscribeToSingleList(
    listId: string,
    callback: (list: ShoppingList | null) => void
  ): Unsubscribe {
    // Use WatermelonDB observers for true real-time updates (no polling!)
    return LocalStorageManager.observeList(listId, callback);
  }
}

/** A list's default name, as formatDateLong writes it: "Mon, 23 Nov 2026" ("Sept" in en-GB). */
const DATE_NAME = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} [A-Z][a-z]{2,4} \d{4}$/;

/**
 * Splits "X (from Y)" into [X, Y]. String search, not a regex: a lazy pattern
 * over a long typed name with an unclosed "(from" backtracked for seconds.
 */
function splitCarried(name: string): [string, string] | null {
  if (!name.endsWith(')')) return null;
  const at = name.lastIndexOf('(from ');
  if (at < 0) return null;
  const origin = name.slice(at + 6, -1);
  if (origin.includes('(') || origin.includes(')')) return null;
  return [name.slice(0, at).trim(), origin.trim()];
}

/**
 * Name for the list a Partial Shop carries the unticked items onto (task 248 L5).
 *
 * It used to copy the old name, so a list made on Sat 28 Nov was called
 * "Mon, 23 Nov 2026" and sat on Home looking five days older than it was,
 * next to the completed trip of the same name. A dated name now gets today's
 * date and keeps where the items started: "Sat, 28 Nov 2026 (from Mon, 23 Nov 2026)".
 * A second carry keeps the first origin rather than nesting "(from … (from …))".
 * A name the family typed themselves ("Christmas") is left alone.
 */
export function carriedListName(oldName: string, now: Date = new Date()): string {
  const today = formatDateLong(now);
  const name = (oldName ?? '').trim();
  if (!name) return today;
  const carried = splitCarried(name);
  const current = carried ? carried[0] : name;
  const origin = carried ? carried[1] : name;
  if (!DATE_NAME.test(current) || !DATE_NAME.test(origin)) return name;
  return origin === today ? today : `${today} (from ${origin})`;
}

export default new ShoppingListManager();
