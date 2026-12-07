import { useState, useEffect, useCallback, useRef } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { ShoppingList, User } from '../models/types';
import ShoppingListManager from '../services/ShoppingListManager';
import FirebaseSyncListener from '../services/FirebaseSyncListener';
import ImageStorageManager from '../services/ImageStorageManager';
import PriceHistoryService from '../services/PriceHistoryService';
import CrashReporting from '../services/CrashReporting';
import { flushUrgentOutbox } from '../services/UrgentNotifier';
import { mergeWithPendingLists as mergePendingPure, PendingListEntry } from '../utils/pendingListsMerge';

/**
 * useShoppingLists Hook
 *
 * Manages shopping list state, subscriptions, and CRUD operations.
 * Uses WatermelonDB as single source of truth with syncStatus marker.
 *
 * Data loading strategy:
 * - Fetches lists directly from database on mount, foreground return, and manual refresh
 * - Observer subscription handles real-time updates between fetches
 * - Direct fetches ensure lists display immediately (observer can be unreliable on remount)
 *
 * Usage:
 *   const { lists, loading, createList, deleteList, refresh } = useShoppingLists(familyGroupId, user);
 */
/** Away from the app at least this long: the Firebase listeners restart on return. */
export const LISTENER_RESTART_AFTER_MS = 60_000;

export function useShoppingLists(familyGroupId: string | null, user: User | null) {
  const [lists, setLists] = useState<ShoppingList[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const appStateRef = useRef<AppStateStatus | string | null | undefined>(AppState.currentState);
  const pendingListsRef = useRef<Map<string, PendingListEntry>>(new Map());
  const lastFamilyGroupIdRef = useRef<string | null>(null);

  // Pure merge lives in utils/pendingListsMerge (now injected there for tests)
  const mergeWithPendingLists = useCallback((updatedLists: ShoppingList[]) =>
    mergePendingPure(updatedLists, pendingListsRef.current, Date.now()), []);

  // Subscribe to real-time list changes
  useEffect(() => {
    if (!familyGroupId) {
      setLoading(false);
      return;
    }

    // Only clear pending lists when familyGroupId actually changes
    // (switching to a different family group)
    if (lastFamilyGroupIdRef.current !== familyGroupId) {
      pendingListsRef.current.clear();
      lastFamilyGroupIdRef.current = familyGroupId;
    }

    const fetchLists = () =>
      ShoppingListManager.getAllActiveLists(familyGroupId).then((activeLists) => {
        setLists(mergeWithPendingLists(activeLists));
      });

    fetchLists()
      .then(() => {
        setLoading(false);
        PriceHistoryService.backfillPriceHistory(familyGroupId)
          .catch(err => CrashReporting.recordError(err as Error, 'useShoppingLists backfillPriceHistory'));
        // Receipt captures that could not upload when scanned (offline).
        ImageStorageManager.processUploadQueue()
          .catch(err => CrashReporting.recordError(err as Error, 'useShoppingLists processUploadQueue'));
        // Urgent markings made offline that never reached the server.
        flushUrgentOutbox();
      })
      .catch(() => setLoading(false));

    // Helper to start Firebase listeners
    // price history listener is intentionally NOT here — startListeningToPriceHistory() runs
    // once('value') on start. Including it here would re-download all records on every foreground.
    const startFirebaseListeners = () => {
      FirebaseSyncListener.stopListeningToLists(familyGroupId);
      FirebaseSyncListener.stopListeningToCategoryHistory(familyGroupId);
      FirebaseSyncListener.stopListeningToStoreLayouts(familyGroupId);
      FirebaseSyncListener.startListeningToLists(familyGroupId);
      FirebaseSyncListener.startListeningToCategoryHistory(familyGroupId);
      FirebaseSyncListener.startListeningToStoreLayouts(familyGroupId);
    };

    // Start listening to Firebase for remote changes
    startFirebaseListeners();

    // Price history listener started ONCE per mount — not inside startFirebaseListeners().
    // After unmount+remount (e.g. family group switch), it starts again with a fresh once('value').
    // Duplicate-listener guard in FirebaseSyncListener (activeListeners.has(key)) prevents double starts.
    FirebaseSyncListener.startListeningToPriceHistory(familyGroupId);

    // Subscribe to local WatermelonDB changes - single source of truth
    const unsubscribeLocal = ShoppingListManager.subscribeToListChanges(
      familyGroupId,
      (updatedLists) => {
        setLists(mergeWithPendingLists(updatedLists));
        setLoading(false);
      }
    );

    // Back in the app: refresh the lists from the local DB every time, and
    // restart the Firebase listeners only after a long time away. A restart
    // downloads every list of the family again (history included), so doing
    // it on each return cost a full download per glance at another app
    // (Fable audit task 137, F1). After a short trip the connection and its
    // listeners are still live and deliver changes themselves.
    let backgroundedAt: number | null = null;
    const handleAppStateChange = (nextAppState: AppStateStatus) => {
      if (nextAppState === 'background' && backgroundedAt === null) {
        backgroundedAt = Date.now();
      }
      if (
        appStateRef.current?.match(/inactive|background/) &&
        nextAppState === 'active'
      ) {
        const awayMs = backgroundedAt === null ? 0 : Date.now() - backgroundedAt;
        backgroundedAt = null;
        if (awayMs >= LISTENER_RESTART_AFTER_MS) startFirebaseListeners();

        fetchLists().catch(err => CrashReporting.recordError(err as Error, 'useShoppingLists fetchLists on foreground'));
        // A push that failed while the phone still counted as online (weak
        // shop Wi-Fi) gets no reconnect event; a return to the app retries it.
        flushUrgentOutbox();
      }
      appStateRef.current = nextAppState;
    };

    const appStateSubscription = AppState.addEventListener('change', handleAppStateChange);

    return () => {
      FirebaseSyncListener.stopListeningToLists(familyGroupId);
      FirebaseSyncListener.stopListeningToCategoryHistory(familyGroupId);
      FirebaseSyncListener.stopListeningToStoreLayouts(familyGroupId);
      FirebaseSyncListener.stopListeningToPriceHistory(familyGroupId);
      unsubscribeLocal();
      appStateSubscription.remove();
    };
  }, [familyGroupId, mergeWithPendingLists]);

  // Create list - save to DB, observer will pick it up
  const createList = useCallback(async (listName: string): Promise<ShoppingList | null> => {
    if (creatingRef.current) return null;
    if (!user) return null;
    if (!familyGroupId) {
      if (__DEV__) {
        if (user.familyGroupId) {
          console.warn('useShoppingLists.createList called without familyGroupId while user has one.', {
            userFamilyGroupId: user.familyGroupId,
          });
        } else {
          console.warn('useShoppingLists.createList called without familyGroupId.');
        }
      }
      return null;
    }

    creatingRef.current = true;
    setCreating(true);

    try {
      const list = await ShoppingListManager.createListOptimistic(
        listName,
        user.uid,
        familyGroupId,
        user
      );
      pendingListsRef.current.set(list.id, { list, addedAt: Date.now() });
      setLists((currentLists) => mergeWithPendingLists(currentLists));
      return list;
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }, [user, familyGroupId, mergeWithPendingLists]);

  // Delete list
  const deleteList = useCallback(async (listId: string): Promise<void> => {
    let deletedItem: ShoppingList | undefined;
    const deletedPending = pendingListsRef.current.get(listId);

    pendingListsRef.current.delete(listId);
    setLists((cur) => {
      deletedItem = cur.find(l => l.id === listId);
      return cur.filter(list => list.id !== listId);
    });

    try {
      await ShoppingListManager.deleteList(listId);
    } catch (error) {
      if (deletedPending) {
        pendingListsRef.current.set(listId, deletedPending);
      }
      if (deletedItem) {
        setLists((cur) => [...cur, deletedItem!].sort((a, b) => b.createdAt - a.createdAt));
      }
      throw error;
    }
  }, []);

  // Refresh lists manually (pull-to-refresh)
  const refresh = useCallback(async (): Promise<void> => {
    if (!familyGroupId) return;

    setLoading(true);
    try {
      const activeLists = await ShoppingListManager.getAllActiveLists(familyGroupId);
      setLists(mergeWithPendingLists(activeLists));
    } finally {
      setLoading(false);
    }
  }, [familyGroupId, mergeWithPendingLists]);

  return {
    lists,
    loading,
    creating,
    createList,
    deleteList,
    refresh,
  };
}

