import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Item } from '../../../models/types';
import PricePredictionService from '../../../services/PricePredictionService';
import PriceHistoryService from '../../../services/PriceHistoryService';
import { ensureCompletedItemsBackfilled } from '../../../services/analyticsItemBackfill';

export type Predictions = { [itemName: string]: number };
export type SmartSuggestions = Map<string, { bestStore: string; bestPrice: number; savings: number }>;

/** Wait this long after the last change of names before reloading. */
export const PREDICTION_DEBOUNCE_MS = 300;

/** Sorted, de-duplicated, lower-cased item names: changes only when a name is added, removed or renamed. */
export function itemNamesKey(items: Item[]): string {
  const names = new Set<string>();
  for (const item of items) {
    if (item && typeof item.name === 'string' && item.name) names.add(item.name.toLowerCase().trim());
  }
  return [...names].sort().join('\u0000');
}

/**
 * Predicted prices and store suggestions for the open list.
 * Loads whenever the family id is known and the set of item names changes,
 * in whatever order the list and its items arrive. Check/quantity/price
 * edits keep the names the same, so they never start a reload.
 */
export function usePricePredictions(
  familyGroupId: string | undefined | null,
  items: Item[],
  onLoaded?: (predictions: Predictions) => void,
) {
  const [predictedPrices, setPredictedPrices] = useState<Predictions>({});
  const [smartSuggestions, setSmartSuggestions] = useState<SmartSuggestions>(() => new Map());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const seqRef = useRef(0);
  const namesKey = useMemo(() => itemNamesKey(items), [items]);

  /** fresh: skip the 30-minute cache (pull to refresh). */
  const reload = useCallback(async (fresh = false) => {
    const seq = ++seqRef.current;
    if (!familyGroupId) return;
    const current = itemsRef.current;
    let predictions: Predictions;
    try {
      if (fresh) await PricePredictionService.invalidate(familyGroupId);
      predictions = await PricePredictionService.getPredictionsForFamilyGroup(familyGroupId);
    } catch {
      predictions = {};
    }
    if (seq !== seqRef.current) return;
    setPredictedPrices(predictions);
    onLoadedRef.current?.(predictions);

    // Suggestions are a separate read: when it fails, the prices stay.
    const names = current.filter(i => i && typeof i.name === 'string' && i.name).map(i => i.name);
    let suggestions: SmartSuggestions = new Map();
    if (names.length > 0) {
      try {
        suggestions = await PriceHistoryService.getSmartSuggestions(familyGroupId, names);
      } catch {
        suggestions = new Map();
      }
    }
    if (seq !== seqRef.current) return;
    setSmartSuggestions(suggestions);
  }, [familyGroupId]);

  useEffect(() => {
    if (!familyGroupId || !namesKey) return;
    const timer = setTimeout(() => { reload(); }, PREDICTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [familyGroupId, namesKey, reload]);

  // After a fresh sign-in the completed trips have no local items yet, so the
  // first load predicts nothing. The backfill runs once per family per app
  // start (shared by every open list); when it brings items, it has already
  // invalidated the cache, and this list reloads once.
  useEffect(() => {
    if (!familyGroupId) return;
    let active = true;
    ensureCompletedItemsBackfilled(familyGroupId).then(({ fetched }) => {
      if (active && fetched > 0) reload();
    });
    return () => { active = false; };
  }, [familyGroupId, reload]);

  // Unmount: late results are dropped.
  useEffect(() => () => { seqRef.current++; }, []);

  return { predictedPrices, smartSuggestions, reload };
}
