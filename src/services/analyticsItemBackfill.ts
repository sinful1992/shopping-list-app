import AsyncStorage from '@react-native-async-storage/async-storage';
import FirebaseSyncListener from './FirebaseSyncListener';
import CrashReporting from './CrashReporting';
import LocalStorageManager from './LocalStorageManager';
import PricePredictionService from './PricePredictionService';
import { onLocalSessionCleared } from './sessionReset';
import { Item } from '../models/types';

/**
 * Pulls items for completed lists that have none stored locally.
 *
 * Analytics reads the local items table only. On a fresh install — or any
 * device that joined the group after a trip was completed — the lists sync
 * but their items never do, so spend, stores and the trend render while the
 * category pie, Most Purchased and the item count silently read empty.
 * HistoryDetailScreen already solves this per list with
 * fetchItemsOnceForHistory; this is the same fetch, batched for the window
 * Analytics is showing.
 *
 * Every fetch is one RTDB query per list, which is exactly the round-trip
 * storm a8aa59c removed from the aggregation, so this is fenced in three ways:
 * only lists with zero local items are ever asked for, every list is asked at
 * most once ever (the attempt is persisted, so a reload or a period change
 * does not ask again), and a single run is capped. fetchItemsOnceForHistory
 * upserts what it finds, so a list that comes back with items is filtered out
 * by the zero-items test from then on regardless of the persisted set.
 */

const ATTEMPTED_PREFIX = '@analytics_item_backfill_';
/**
 * v2 records only lists whose fetch came back empty. v1 also recorded lists
 * that came back with items, so after a sign-out wiped the items they were
 * skipped forever (ada #17540); v1 sets are ignored and removed on sign-out.
 */
const ATTEMPTED_KEY = (familyGroupId: string) => `${ATTEMPTED_PREFIX}v2_${familyGroupId}`;

/** One run's ceiling on RTDB queries. A year of history converges over a few loads. */
const MAX_LISTS_PER_RUN = 40;

/** Queries in flight at once. */
const CONCURRENCY = 5;

/** Mirrors AsyncStorage so a reload inside the session costs no read. */
const attemptedCache = new Map<string, Set<string>>();

async function loadAttempted(familyGroupId: string): Promise<Set<string>> {
  const cached = attemptedCache.get(familyGroupId);
  if (cached) return cached;

  let ids: string[] = [];
  try {
    const raw = await AsyncStorage.getItem(ATTEMPTED_KEY(familyGroupId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) ids = parsed.filter((id): id is string => typeof id === 'string');
    }
  } catch {
    // A corrupt or unreadable flag costs one repeat fetch, not a broken screen.
  }

  const set = new Set(ids);
  attemptedCache.set(familyGroupId, set);
  return set;
}

/**
 * Reset between family groups in tests; the cache is module state.
 * @internal test seam
 */
export function _resetAttemptedCache(): void {
  attemptedCache.clear();
}

/**
 * @param listIds Completed lists in the window that have no local items.
 * @returns The items that were found, already upserted locally.
 */
export async function backfillMissingItems(
  familyGroupId: string,
  listIds: string[],
): Promise<Item[]> {
  if (listIds.length === 0) return [];

  const attempted = await loadAttempted(familyGroupId);
  const pending = listIds.filter(id => !attempted.has(id)).slice(0, MAX_LISTS_PER_RUN);
  if (pending.length === 0) return [];

  const fetched: Item[] = [];
  let anyAttemptRecorded = false;

  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const chunk = pending.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      chunk.map(listId => FirebaseSyncListener.fetchItemsOnceForHistory(familyGroupId, listId)),
    );

    results.forEach((result, index) => {
      if (result.status !== 'fulfilled') return;
      // Only a fetch that resolved empty is recorded. A rejection is offline or
      // a permission blip — marking it would blank the item half permanently.
      // A list that came back with items now has local items, so the caller's
      // zero-items test skips it; and if those items are wiped (sign-out), it
      // must be fetched again rather than skipped.
      if (result.value.length === 0) {
        attempted.add(chunk[index]);
        anyAttemptRecorded = true;
      }
      fetched.push(...result.value);
    });
  }

  if (anyAttemptRecorded) {
    try {
      await AsyncStorage.setItem(ATTEMPTED_KEY(familyGroupId), JSON.stringify(Array.from(attempted)));
    } catch (e) {
      CrashReporting.recordError(e as Error, 'analyticsItemBackfill persist attempted');
    }
  }

  return fetched;
}

/**
 * How many of the newest completed lists a prediction backfill looks at.
 * backfillMissingItems still asks Firebase for at most MAX_LISTS_PER_RUN.
 */
const PREDICTION_WINDOW = 200;

/** One run per family per app start; shared by every caller. */
const predictionRuns = new Map<string, Promise<{ fetched: number }>>();

/**
 * @internal test seam
 */
export function _resetPredictionRuns(): void {
  predictionRuns.clear();
}

async function runPredictionBackfill(familyGroupId: string): Promise<{ fetched: number; completed: number }> {
  const completed = await LocalStorageManager.getCompletedLists(familyGroupId);
  const recent = completed.slice(0, PREDICTION_WINDOW);
  if (recent.length === 0) return { fetched: 0, completed: 0 };

  const items = await LocalStorageManager.getItemsForLists(recent.map(l => l.id));
  const withItems = new Set(items.map(i => i.listId));
  const missing = recent.filter(l => !withItems.has(l.id)).map(l => l.id);
  const fetched = await backfillMissingItems(familyGroupId, missing);

  if (fetched.length > 0) {
    // Predictions computed before these items landed are stale; drop them once
    // here, so every screen that waits on this run reloads from fresh data.
    try {
      await PricePredictionService.invalidate(familyGroupId);
    } catch (e) {
      // The items are saved; screens still reload and the 30-min cache expires.
      CrashReporting.recordError(e as Error, 'analyticsItemBackfill invalidate predictions');
    }
  }
  return { fetched: fetched.length, completed: recent.length };
}

/**
 * Price predictions read the local items of completed trips only. After a
 * fresh sign-in the trips sync but their items do not (History fetches them
 * one trip at a time, on open), so every predicted price reads £0.00 until
 * each trip is opened. This pulls those items once per family per app start
 * and, when any arrive, invalidates the prediction cache.
 *
 * A run that finds no completed lists (the lists themselves are still
 * syncing) or that throws is not kept, so the next caller tries again. Lists
 * whose fetch failed stay out of the attempted set (backfillMissingItems), so
 * an offline start retries them on the next app start.
 */
export function ensureCompletedItemsBackfilled(familyGroupId: string): Promise<{ fetched: number }> {
  const running = predictionRuns.get(familyGroupId);
  if (running) return running;

  const run = runPredictionBackfill(familyGroupId).then(
    ({ fetched, completed }) => {
      if (completed === 0) predictionRuns.delete(familyGroupId);
      return { fetched };
    },
    error => {
      predictionRuns.delete(familyGroupId);
      CrashReporting.recordError(error as Error, 'analyticsItemBackfill ensureCompletedItemsBackfilled');
      return { fetched: 0 };
    },
  );
  predictionRuns.set(familyGroupId, run);
  return run;
}

/**
 * Sign-out wipes every local list and item: forget which lists were fetched
 * and which runs finished, so the next sign-in (any account, same app session
 * or not) backfills from scratch. Never throws: sign-out must not fail on it.
 */
export async function resetItemBackfillState(): Promise<void> {
  attemptedCache.clear();
  predictionRuns.clear();
  try {
    const keys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith(ATTEMPTED_PREFIX));
    if (keys.length > 0) await AsyncStorage.removeMany(keys);
  } catch (e) {
    CrashReporting.recordError(e as Error, 'analyticsItemBackfill resetItemBackfillState');
  }
}

onLocalSessionCleared(resetItemBackfillState);
