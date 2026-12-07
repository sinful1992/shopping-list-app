import { getDatabase, ref, get, query, orderByChild, equalTo, startAt, onChildAdded, onChildChanged, onChildRemoved, child } from '@react-native-firebase/database';
import { isUnsentLocalChange } from './storage/syncState';
import { keepsLocalLayout } from './storage/storeLayouts';
import { ShoppingList, Item, CategoryHistory, PriceHistoryRecord, Unsubscribe } from '../models/types';
import {
  mapFirebaseList,
  mapFirebaseItem,
  mapFirebaseStoreLayout,
  FirebaseListPayload,
  FirebaseItemPayload,
  FirebaseStoreLayoutPayload,
} from './storage/firebaseMappers';
import LocalStorageManager from './LocalStorageManager';
import CrashReporting from './CrashReporting';
import { hasListChanged, revivesDeletedList } from './storage/mappers';
import { ServerCopies } from './storage/serverCopies';
import { v4 as uuidv4 } from 'uuid';

/**
 * FirebaseSyncListener
 * Listens to Firebase Realtime Database changes and syncs them to local WatermelonDB
 * This enables true real-time sync across devices
 * Implements Requirements: 4.4, 9.5
 */
/**
 * A category-history leaf is { usageCount, lastUsedAt, createdAt }. An item
 * name with '/' in it was once written two levels deep, so under its first
 * part sits an object of categories instead: that is not a category of this
 * item and is skipped.
 */
export function isCategoryUsageRecord(data: unknown): boolean {
  return !!data && typeof data === 'object' && typeof (data as { usageCount?: unknown }).usageCount === 'number';
}

class FirebaseSyncListener {
  private activeListeners: Map<string, () => void> = new Map();
  private itemListenerRefs: Map<string, number> = new Map();
  // Bumped by stopAllListeners (sign-out): a write already under way for the
  // old account checks it and is dropped, so cleared data isn't written back.
  private generation = 0;

  /**
   * Start listening to all lists for a family group
   * When Firebase data changes, update local WatermelonDB
   */
  startListeningToLists(familyGroupId: string): Unsubscribe {
    const key = `lists_${familyGroupId}`;

    if (this.activeListeners.has(key)) {
      return this.activeListeners.get(key)!;
    }

    const gen = this.generation;
    const db = getDatabase();
    const listsRef = ref(db, `familyGroups/${familyGroupId}/lists`);
    const initialIds = new Set<string>();
    let initialLoadDone = false;
    // child_added that came while the initial get() ran (task 240). Dropping
    // them lost a list another member made in that window, or one a
    // cache-answered get() did not have, until the screen was opened again.
    const earlyAdds = new Map<string, FirebaseListPayload>();
    const flushEarlyAdds = async () => {
      const held = [...earlyAdds];
      earlyAdds.clear();
      for (const [listId, data] of held) {
        if (initialIds.has(listId) || gen !== this.generation) continue;
        await this.syncListToLocal(listId, data, familyGroupId, gen);
      }
    };

    // child_added: held during initial load, handles new records after
    const unsubChildAdded = onChildAdded(listsRef, async (snapshot) => {
      if (!snapshot.key || !snapshot.val()) return;
      if (!initialLoadDone) {
        earlyAdds.set(snapshot.key, snapshot.val());
        return;
      }
      if (initialIds.has(snapshot.key)) return;
      await this.syncListToLocal(snapshot.key, snapshot.val(), familyGroupId, gen);
    });

    // once('value'): sole initial load path
    get(listsRef).then(async (snapshot) => {
      const lists: ShoppingList[] = [];
      snapshot.forEach(snap => {
        if (snap.key && snap.val()) {
          initialIds.add(snap.key);
          const data: FirebaseListPayload = snap.val();
          const list = mapFirebaseList(snap.key, data, familyGroupId);
          if (gen === this.generation) ServerCopies.note('list', snap.key, list); // rank 20: base for field updates
          lists.push(list);
        }
      });
      initialLoadDone = true;
      if (lists.length > 0 && gen === this.generation) {
        await LocalStorageManager.saveListsBatch(lists);
      }
    }).catch(err => {
      initialLoadDone = true;
      CrashReporting.recordError(err as Error, 'FirebaseSyncListener lists initial load');
    }).then(flushEarlyAdds);

    const unsubChildChanged = onChildChanged(listsRef, async (snapshot) => {
      const listId = snapshot.key;
      const listData = snapshot.val();

      if (listId && listData) {
        if (!initialLoadDone && earlyAdds.has(listId)) earlyAdds.set(listId, listData);
        await this.syncListToLocal(listId, listData, familyGroupId, gen);
      }
    });

    const unsubChildRemoved = onChildRemoved(listsRef, async (snapshot) => {
      const listId = snapshot.key;
      // A list made and deleted while the initial get() ran must not come back (ada #17447).
      if (listId) earlyAdds.delete(listId);

      if (listId && gen === this.generation) {
        ServerCopies.note('list', listId, null);
        try {
          await LocalStorageManager.updateList(listId, {
            status: 'deleted',
            syncStatus: 'synced',
          });
        } catch (error) {
          CrashReporting.recordError(error as Error, 'FirebaseSyncListener list deletion');
        }
      }
    });

    const unsubscribe = () => {
      unsubChildAdded();
      unsubChildChanged();
      unsubChildRemoved();
      this.activeListeners.delete(key);
    };

    this.activeListeners.set(key, unsubscribe);
    return unsubscribe;
  }

  /**
   * Start listening to items for a specific list. Home (for the urgent count
   * on active lists) and the open list share one listener, so it is counted:
   * each caller's unsubscribe releases its own hold, and the Firebase
   * listener stops when the last one is released.
   */
  startListeningToItems(familyGroupId: string, listId: string): Unsubscribe {
    const key = `items_${familyGroupId}_${listId}`;
    if (!this.activeListeners.has(key)) {
      this.activeListeners.set(key, this.openItemsListener(familyGroupId, listId, key));
    }
    this.itemListenerRefs.set(key, (this.itemListenerRefs.get(key) ?? 0) + 1);
    // stopAllListeners can tear this one down and a later call open a fresh
    // one under the same key; a stale hold must not release the new one.
    const teardown = this.activeListeners.get(key);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.activeListeners.get(key) !== teardown) return;
      const refs = (this.itemListenerRefs.get(key) ?? 1) - 1;
      if (refs > 0) {
        this.itemListenerRefs.set(key, refs);
        return;
      }
      teardown?.();
    };
  }

  private openItemsListener(familyGroupId: string, listId: string, key: string): Unsubscribe {
    const db = getDatabase();
    const itemsRef = ref(db, `familyGroups/${familyGroupId}/items`);
    const gen = this.generation;
    let isCancelled = false;
    const initialItemIds = new Set<string>();
    // updatedAt of each item in the initial snapshot. A cache-answered get()
    // can hold an older copy than a held child_added (one without the price).
    const initialUpdatedAt = new Map<string, number>();

    const filteredRef = query(itemsRef, orderByChild('listId'), equalTo(listId));
    let initialLoadDone = false;
    // child_added that came while the initial get() ran (task 240): another
    // member's new item, with its price, was lost until the list was reopened.
    const earlyAdds = new Map<string, FirebaseItemPayload>();
    const flushEarlyAdds = async () => {
      const held = [...earlyAdds];
      earlyAdds.clear();
      for (const [itemId, data] of held) {
        if (isCancelled || gen !== this.generation) return;
        if (initialItemIds.has(itemId) && (data.updatedAt ?? 0) <= (initialUpdatedAt.get(itemId) ?? 0)) continue;
        await this.syncItemToLocal(listId, itemId, data, gen);
      }
    };

    // child_added: held during initial load, handles new records after
    const unsubChildAdded = onChildAdded(filteredRef, async (snap) => {
      if (!snap.key) return;
      if (!initialLoadDone) {
        if (snap.val()) earlyAdds.set(snap.key, snap.val());
        return;
      }
      if (initialItemIds.has(snap.key)) return;
      await this.syncItemToLocal(listId, snap.key, snap.val(), gen);
    });

    // once('value'): sole initial load path. The local read comes first: an item
    // already synced before the server read and missing from it was deleted remotely.
    LocalStorageManager.getItemsForList(listId).then(async (itemsBeforeLoad) => {
      const syncedBeforeLoad = new Set(
        itemsBeforeLoad.filter(i => i.syncStatus === 'synced').map(i => i.id)
      );
      const snapshot = await get(filteredRef);
      if (isCancelled) return;
      const entries: { id: string; data: any }[] = [];
      snapshot.forEach(snap => {
        if (snap.key && snap.val()) {
          initialItemIds.add(snap.key);
          initialUpdatedAt.set(snap.key, snap.val().updatedAt ?? 0);
          entries.push({ id: snap.key, data: snap.val() });
        }
      });
      initialLoadDone = true;

      const localItems = await LocalStorageManager.getItemsForList(listId);
      if (isCancelled) return;
      const localMap = new Map(localItems.map(i => [i.id, i]));
      const toSync: Item[] = [];
      const blank: string[] = []; // 1.54.3: rows stored before item rows kept their sync state
      for (const { id, data } of entries) {
        const item = mapFirebaseItem(id, listId, data);
        if (gen === this.generation) ServerCopies.note('item', id, item); // rank 20: base for field updates
        const existing = localMap.get(id);
        if (existing && !this.hasItemChanged(existing, item)) {
          if (!existing.syncStatus) blank.push(id);
          continue;
        }
        if (this.keepsLocal(existing, data.updatedAt)) continue;
        toSync.push(item);
      }
      if (toSync.length > 0 && !isCancelled && gen === this.generation) {
        await LocalStorageManager.saveItemsBatchUpsert(toSync);
      }
      if (blank.length > 0 && !isCancelled && gen === this.generation) {
        try {
          await LocalStorageManager.markItemsSyncedIfBlank(blank);
        } catch (error) {
          CrashReporting.recordError(error as Error, 'FirebaseSyncListener markItemsSyncedIfBlank');
        }
      }
      const missing = new Set(localItems
        .filter(i => i.syncStatus === 'synced' && syncedBeforeLoad.has(i.id) && !initialItemIds.has(i.id) && !earlyAdds.has(i.id))
        .map(i => i.id));
      if (missing.size > 0) {
        // Re-read: an item ticked while the upsert ran is pending now and stays
        const deletedRemotely = (await LocalStorageManager.getItemsForList(listId))
          .filter(i => missing.has(i.id) && i.syncStatus === 'synced')
          .map(i => i.id);
        if (isCancelled || gen !== this.generation || deletedRemotely.length === 0) return;
        await LocalStorageManager.deleteItemsBatch(deletedRemotely);
      }
    }).catch(err => {
      initialLoadDone = true;
      CrashReporting.recordError(err as Error, 'FirebaseSyncListener items initial load');
    }).then(flushEarlyAdds);

    const unsubChildChanged = onChildChanged(filteredRef, async (snapshot) => {
      const itemId = snapshot.key;
      const itemData = snapshot.val();
      if (itemId && itemData) {
        if (!initialLoadDone && earlyAdds.has(itemId)) earlyAdds.set(itemId, itemData);
        await this.syncItemToLocal(listId, itemId, itemData, gen);
      }
    });

    const unsubChildRemoved = onChildRemoved(filteredRef, async (snapshot) => {
      const itemId = snapshot.key;
      if (!itemId) return;
      // An item added and removed while the initial get() ran must not come back (ada #17447).
      earlyAdds.delete(itemId);
      try {
        const snap = await get(child(itemsRef, itemId));
        if (snap.exists() || gen !== this.generation) return;
        ServerCopies.note('item', itemId, null);
        await LocalStorageManager.deleteItem(itemId);
      } catch (error) {
        CrashReporting.recordError(error as Error, 'FirebaseSyncListener item deletion');
      }
    });

    return () => {
      isCancelled = true;
      unsubChildAdded();
      unsubChildChanged();
      unsubChildRemoved();
      this.activeListeners.delete(key);
      this.itemListenerRefs.delete(key);
    };
  }

  /**
   * Sync a list from Firebase to local WatermelonDB
   * Skips the write if the list already exists locally with identical data,
   * preventing observer flicker from echo-back writes.
   */
  private async syncListToLocal(
    listId: string,
    firebaseData: FirebaseListPayload,
    familyGroupId: string,
    gen: number
  ): Promise<void> {
    try {
      const existingList = await LocalStorageManager.getList(listId);
      const resolvedFamilyGroupId = firebaseData.familyGroupId
        || existingList?.familyGroupId
        || familyGroupId;

      const incomingList = mapFirebaseList(listId, firebaseData, resolvedFamilyGroupId);
      if (gen === this.generation) ServerCopies.note('list', listId, incomingList); // rank 20

      if (existingList && !hasListChanged(existingList, incomingList)) {
        return;
      }
      // A deleted list is never restored. An older snapshot or a late echo
      // (a quick scan's receipt write landing after Skip) must not bring it
      // back as an empty active list.
      if (revivesDeletedList(existingList, incomingList)) {
        return;
      }
      if (gen !== this.generation) return;

      await LocalStorageManager.saveList(incomingList);

      // When a list transitions to completed, proactively sync all its items.
      // startListeningToItems only runs while ListDetailScreen is open, so any
      // device that wasn't viewing the list would otherwise miss receipt scan
      // updates (prices, checked status, new items). This ensures all devices
      // receive complete item data automatically, without requiring screen navigation.
      const wasCompleted = existingList?.status === 'completed';
      if (incomingList.status === 'completed' && !wasCompleted) {
        this.fetchItemsOnceForHistory(resolvedFamilyGroupId, listId).catch(err =>
          CrashReporting.recordError(err as Error, 'FirebaseSyncListener syncListToLocal items backfill')
        );
      }
    } catch (error) {
      CrashReporting.recordError(error as Error, 'FirebaseSyncListener syncListToLocal');
    }
  }

  /**
   * Sync an item from Firebase to local WatermelonDB
   * Skips the write if the item already exists locally with identical data,
   * preventing observer flicker from echo-back writes.
   */
  private async syncItemToLocal(listId: string, itemId: string, firebaseData: FirebaseItemPayload, gen: number): Promise<void> {
    try {
      const existingItem = await LocalStorageManager.getItem(itemId);
      const item = mapFirebaseItem(itemId, listId, firebaseData);
      if (gen === this.generation) ServerCopies.note('item', itemId, item); // rank 20: base for field updates

      if (existingItem && !this.hasItemChanged(existingItem, item)) {
        return;
      }

      if (this.keepsLocal(existingItem, firebaseData.updatedAt)) {
        return;
      }
      if (gen !== this.generation) return;

      await LocalStorageManager.saveItem(item);
    } catch (error) {
      CrashReporting.recordError(error as Error, 'FirebaseSyncListener syncItemToLocal');
    }
  }

  /**
   * Rank 20: a snapshot older than the local copy is skipped only while the local copy has a change
   * of its own still on its way. A synced local copy takes the server's: with field-level writes the
   * server can hold a merge of two phones' edits under the older phone's updatedAt, and skipping it
   * would leave this phone without the other phone's field for good.
   */
  private keepsLocal(existing: Item | null | undefined, incomingUpdatedAt: number | undefined): boolean {
    return !!existing && isUnsentLocalChange(existing.syncStatus) && existing.updatedAt > (incomingUpdatedAt || 0);
  }

  /**
   * Compare local and incoming item data to detect meaningful changes.
   * Returns true if any user-visible field differs.
   */
  private hasItemChanged(local: Item, incoming: Item): boolean {
    return (
      local.name !== incoming.name ||
      local.quantity !== incoming.quantity ||
      local.price !== incoming.price ||
      local.checked !== incoming.checked ||
      local.category !== incoming.category ||
      local.sortOrder !== incoming.sortOrder ||
      local.unitQty !== incoming.unitQty ||
      local.measurementUnit !== incoming.measurementUnit ||
      local.measurementValue !== incoming.measurementValue ||
      (local.isUrgent === true) !== (incoming.isUrgent === true)
    );
  }

  /**
   * One-time fetch of items for a completed list from Firebase.
   * Used by HistoryDetailScreen when local DB has no items for the list
   * (e.g. fresh install or new device where items were never synced locally).
   * Saves results to WatermelonDB so subsequent opens are instant.
   */
  async fetchItemsOnceForHistory(familyGroupId: string, listId: string): Promise<Item[]> {
    const db = getDatabase();
    const itemsRef = ref(db, `familyGroups/${familyGroupId}/items`);
    const filteredRef = query(itemsRef, orderByChild('listId'), equalTo(listId));
    const gen = this.generation;
    const snapshot = await get(filteredRef);
    const items: Item[] = [];
    snapshot.forEach(snap => {
      if (snap.key) {
        const item = mapFirebaseItem(snap.key, listId, snap.val());
        if (gen === this.generation) ServerCopies.note('item', snap.key, item); // rank 20
        items.push(item);
      }
    });
    if (items.length > 0 && gen === this.generation) {
      await LocalStorageManager.saveItemsBatchUpsert(items);
    }
    return items;
  }

  /**
   * Read one list straight from Firebase, without saving it. History uses it
   * when a push opens a trip this device has not synced yet (cold start, or
   * the push arrived before the list's sync write). The lists listener stays
   * the only writer, so an older read can never overwrite a newer sync, and the
   * listener still sees the completion and fetches the trip's items. Returns
   * null if Firebase has no such list.
   */
  async fetchListOnceForHistory(familyGroupId: string, listId: string): Promise<ShoppingList | null> {
    const snapshot = await get(ref(getDatabase(), `familyGroups/${familyGroupId}/lists/${listId}`));
    const data: FirebaseListPayload | null = snapshot.val();
    return data ? mapFirebaseList(listId, data, familyGroupId) : null;
  }

  /**
   * Stop all active listeners
   * @internal test seam
   */
  stopAllListeners(): void {
    this.generation++;
    this.activeListeners.forEach((unsubscribe) => unsubscribe());
    this.activeListeners.clear();
  }

  /**
   * Stop listening to lists for a family group
   */
  stopListeningToLists(familyGroupId: string): void {
    const key = `lists_${familyGroupId}`;
    const unsubscribe = this.activeListeners.get(key);
    if (unsubscribe) {
      unsubscribe();
    }
  }

  /**
   * Start listening to category history for a family group
   * Syncs Firebase category usage data to local WatermelonDB
   */
  startListeningToCategoryHistory(familyGroupId: string): Unsubscribe {
    const key = `category_history_${familyGroupId}`;

    if (this.activeListeners.has(key)) {
      return this.activeListeners.get(key)!;
    }

    const gen = this.generation;
    const categoryHistoryRef = ref(getDatabase(), `familyGroups/${familyGroupId}/categoryHistory`);
    let initialLoadDone = false;

    const unsubChildAdded = onChildAdded(categoryHistoryRef, async (itemSnapshot) => {
      if (!initialLoadDone) return;
      const itemHash = itemSnapshot.key;
      if (!itemHash) return;
      const categoriesForItem = itemSnapshot.val();
      if (!categoriesForItem || typeof categoriesForItem !== 'object') return;
      for (const category of Object.keys(categoriesForItem)) {
        if (!isCategoryUsageRecord(categoriesForItem[category])) continue;
        await this.syncCategoryHistoryToLocal(familyGroupId, itemHash, category, categoriesForItem[category], gen);
      }
    });

    get(categoryHistoryRef).then(async (snapshot) => {
      const batch: { itemHash: string; category: string; data: any }[] = [];
      snapshot.forEach(itemSnapshot => {
        const itemHash = itemSnapshot.key;
        if (!itemHash) return;
        const categoriesForItem = itemSnapshot.val();
        if (!categoriesForItem || typeof categoriesForItem !== 'object') return;
        for (const category of Object.keys(categoriesForItem)) {
          if (!isCategoryUsageRecord(categoriesForItem[category])) continue;
          batch.push({ itemHash, category, data: categoriesForItem[category] });
        }
      });
      if (batch.length > 0 && gen === this.generation) {
        await LocalStorageManager.saveCategoryHistoryBatch(familyGroupId, batch);
      }
      initialLoadDone = true;
    }).catch(err => {
      initialLoadDone = true;
      CrashReporting.recordError(err as Error, 'FirebaseSyncListener categoryHistory initial load');
    });

    const unsubChildChanged = onChildChanged(categoryHistoryRef, async (itemSnapshot) => {
      const itemHash = itemSnapshot.key;
      if (itemHash) {
        const categoriesForItem = itemSnapshot.val();
        if (!categoriesForItem || typeof categoriesForItem !== 'object') return;
        for (const category of Object.keys(categoriesForItem)) {
          if (!isCategoryUsageRecord(categoriesForItem[category])) continue;
          await this.syncCategoryHistoryToLocal(familyGroupId, itemHash, category, categoriesForItem[category], gen);
        }
      }
    });

    const unsubscribe = () => {
      unsubChildAdded();
      unsubChildChanged();
      this.activeListeners.delete(key);
    };

    this.activeListeners.set(key, unsubscribe);
    return unsubscribe;
  }

  /**
   * Sync category history data from Firebase to local WatermelonDB
   */
  private async syncCategoryHistoryToLocal(
    familyGroupId: string,
    itemHash: string,
    category: string,
    firebaseData: any,
    gen: number
  ): Promise<void> {
    try {
      const itemNameNormalized = itemHash.replace(/_/g, '.');

      const existingRecords = await LocalStorageManager.getCategoryHistoryForItem(
        familyGroupId,
        itemNameNormalized
      );

      const existing = existingRecords.find((record) => record.category === category);
      if (gen !== this.generation) return;

      if (existing) {
        await LocalStorageManager.updateCategoryHistory(existing.id, {
          usageCount: firebaseData.usageCount || 1,
          lastUsedAt: firebaseData.lastUsedAt ?? Date.now(),
        });
      } else {
        const categoryHistory: CategoryHistory = {
          id: uuidv4(),
          familyGroupId,
          itemNameNormalized,
          category,
          usageCount: firebaseData.usageCount || 1,
          lastUsedAt: firebaseData.lastUsedAt ?? Date.now(),
          createdAt: firebaseData.createdAt ?? Date.now(),
        };

        await LocalStorageManager.saveCategoryHistory(categoryHistory);
      }
    } catch (error) {
      CrashReporting.recordError(error as Error, 'FirebaseSyncListener syncCategoryHistoryToLocal');
    }
  }

  /**
   * Stop listening to category history for a family group
   */
  stopListeningToCategoryHistory(familyGroupId: string): void {
    const key = `category_history_${familyGroupId}`;
    const unsubscribe = this.activeListeners.get(key);
    if (unsubscribe) {
      unsubscribe();
    }
  }

  /**
   * Map raw Firebase data to a PriceHistoryRecord.
   * Returns null for malformed records (missing id or price) so callers can skip them.
   */
  private mapToPriceRecord(data: any): PriceHistoryRecord | null {
    if (!data?.id || data?.price === undefined || data?.price === null) {
      CrashReporting.recordError(
        new Error(`Malformed priceHistory record: id=${data?.id}, price=${data?.price}`),
        'FirebaseSyncListener.mapToPriceRecord'
      );
      return null;
    }
    return {
      id: data.id,
      itemName: data.itemName ?? '',
      itemNameNormalized: data.itemNameNormalized ?? '',
      price: data.price,
      storeName: data.storeName ?? null,
      listId: data.listId ?? null,
      recordedAt: data.recordedAt ?? 0,
      familyGroupId: data.familyGroupId ?? '',
    };
  }

  /**
   * Start listening to price history for a family group.
   * Phase 1: bulk load all existing records via once('value').
   * Phase 2: stream new records via child_added filtered to post-session timestamps.
   */
  startListeningToPriceHistory(familyGroupId: string): Unsubscribe {
    const key = `price_history_${familyGroupId}`;
    if (this.activeListeners.has(key)) {
      return this.activeListeners.get(key)!;
    }

    const db = getDatabase();
    const baseRef = ref(db, `familyGroups/${familyGroupId}/priceHistory`);
    const sessionStart = Date.now();
    const gen = this.generation;

    // Delta sync: only fetch records newer than what's already cached locally.
    // Falls back to a full fetch on first install (latestLocal === null).
    LocalStorageManager.getLatestPriceHistoryTimestamp(familyGroupId).then(latestLocal => {
      const bulkRef = latestLocal !== null
        ? query(baseRef, orderByChild('recordedAt'), startAt(latestLocal + 1))
        : baseRef;
      return get(bulkRef).then(async (snapshot) => {
        const records: PriceHistoryRecord[] = [];
        snapshot.forEach(snap => {
          const data = snap.val();
          if (data) {
            const record = this.mapToPriceRecord(data);
            if (record) records.push(record);
          }
        });
        if (records.length > 0 && gen === this.generation) {
          await LocalStorageManager.savePriceHistoryBatch(records);
        }
      });
    }).catch(err => CrashReporting.recordError(err as Error, 'FirebaseSyncListener priceHistory batch'));

    const ongoingRef = query(baseRef, orderByChild('recordedAt'), startAt(sessionStart));
    const saveSnapshot = (event: string) => async (snapshot: any) => {
      try {
        const data = snapshot.val();
        if (data) {
          const record = this.mapToPriceRecord(data);
          if (record && gen === this.generation) await LocalStorageManager.savePriceHistoryRecord(record);
        }
      } catch (err) {
        CrashReporting.recordError(err as Error, `FirebaseSyncListener priceHistory ${event}`);
      }
    };
    const unsubChildAdded = onChildAdded(ongoingRef, saveSnapshot('child_added'));
    // A purchase keeps one record id, so a corrected price (a receipt
    // replacing what was typed in the shop) arrives as a change, not an add.
    const unsubChildChanged = onChildChanged(ongoingRef, saveSnapshot('child_changed'));

    const unsubscribe = () => {
      unsubChildAdded();
      unsubChildChanged();
      this.activeListeners.delete(key);
    };
    this.activeListeners.set(key, unsubscribe);
    return unsubscribe;
  }

  /**
   * Start listening to store layouts for a family group
   */
  startListeningToStoreLayouts(familyGroupId: string): Unsubscribe {
    const key = `storeLayouts_${familyGroupId}`;

    if (this.activeListeners.has(key)) {
      return this.activeListeners.get(key)!;
    }

    const gen = this.generation;
    const layoutsRef = ref(getDatabase(), `familyGroups/${familyGroupId}/storeLayouts`);
    let initialLoadDone = false;

    const unsubChildAdded = onChildAdded(layoutsRef, async (snapshot) => {
      if (!initialLoadDone) return;
      const layoutId = snapshot.key;
      const data = snapshot.val();
      if (!layoutId || !data) return;
      await this.syncStoreLayoutToLocal(familyGroupId, layoutId, data, gen);
    });

    get(layoutsRef).then(async (snapshot) => {
      const batch: { layoutId: string; data: any }[] = [];
      snapshot.forEach(snap => {
        const layoutId = snap.key;
        const data = snap.val();
        if (layoutId && data) {
          batch.push({ layoutId, data });
        }
      });
      if (batch.length > 0 && gen === this.generation) {
        await LocalStorageManager.saveStoreLayoutsBatch(familyGroupId, batch);
      }
      initialLoadDone = true;
    }).catch(err => {
      initialLoadDone = true;
      CrashReporting.recordError(err as Error, 'FirebaseSyncListener storeLayouts initial load');
    });

    const unsubChildChanged = onChildChanged(layoutsRef, async (snapshot) => {
      const layoutId = snapshot.key;
      const data = snapshot.val();
      if (layoutId && data) {
        await this.syncStoreLayoutToLocal(familyGroupId, layoutId, data, gen);
      }
    });

    const unsubChildRemoved = onChildRemoved(layoutsRef, async (snapshot) => {
      const layoutId = snapshot.key;
      if (layoutId && gen === this.generation) {
        try {
          await LocalStorageManager.deleteStoreLayout(layoutId);
        } catch (error) {
          CrashReporting.recordError(error as Error, 'FirebaseSyncListener store layout deletion');
        }
      }
    });

    const unsubscribe = () => {
      unsubChildAdded();
      unsubChildChanged();
      unsubChildRemoved();
      this.activeListeners.delete(key);
    };

    this.activeListeners.set(key, unsubscribe);
    return unsubscribe;
  }

  private async syncStoreLayoutToLocal(
    familyGroupId: string,
    layoutId: string,
    firebaseData: FirebaseStoreLayoutPayload,
    gen: number
  ): Promise<void> {
    try {
      const existing = await LocalStorageManager.getStoreLayoutById(layoutId);
      if (gen !== this.generation) return;

      const incomingLayout = mapFirebaseStoreLayout(layoutId, firebaseData, familyGroupId);

      if (keepsLocalLayout(existing, incomingLayout.updatedAt)) return;
      if (existing) {
        await LocalStorageManager.updateStoreLayout(layoutId, {
          categoryOrder: incomingLayout.categoryOrder,
          updatedAt: incomingLayout.updatedAt,
          syncStatus: 'synced',
        });
      } else {
        await LocalStorageManager.saveStoreLayout(incomingLayout);
      }
    } catch (error) {
      CrashReporting.recordError(error as Error, 'FirebaseSyncListener syncStoreLayoutToLocal');
    }
  }

  /**
   * Stop listening to store layouts for a family group
   */
  stopListeningToStoreLayouts(familyGroupId: string): void {
    const key = `storeLayouts_${familyGroupId}`;
    const unsubscribe = this.activeListeners.get(key);
    if (unsubscribe) {
      unsubscribe();
    }
  }

  /**
   * Stop listening to price history for a family group
   */
  stopListeningToPriceHistory(familyGroupId: string): void {
    const key = `price_history_${familyGroupId}`;
    const unsubscribe = this.activeListeners.get(key);
    if (unsubscribe) {
      unsubscribe();
    }
  }
}

export default new FirebaseSyncListener();
