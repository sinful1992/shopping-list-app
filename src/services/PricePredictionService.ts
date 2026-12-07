import AsyncStorage from '@react-native-async-storage/async-storage';

import ShoppingListManager from './ShoppingListManager';
import LocalStorageManager from './LocalStorageManager';
import { safeJsonParse } from '../utils/safeJsonParse';
import { onLocalSessionCleared } from './sessionReset';

/**
 * PricePredictionService
 * Efficiently predicts item prices based on historical purchase data
 * Uses caching to avoid expensive recalculations on every item add
 */
class PricePredictionService {
  private static instance: PricePredictionService;
  private predictionCache: Map<string, { [itemName: string]: number }> = new Map();
  private cacheTimestamps: Map<string, number> = new Map();
  /** Bumped by invalidate: a calculation that started before it must not cache its result. */
  private generations: Map<string, number> = new Map();
  /** Bumped by clearAll (sign-out): drops every calculation in flight, any family. */
  private epoch = 0;
  private readonly CACHE_TTL = 1000 * 60 * 30; // 30 minutes
  private readonly STORAGE_KEY_PREFIX = '@price_predictions_';

  private constructor() {}

  static getInstance(): PricePredictionService {
    if (!PricePredictionService.instance) {
      PricePredictionService.instance = new PricePredictionService();
    }
    return PricePredictionService.instance;
  }

  /**
   * Get predicted prices for items in a family group
   * Uses cached data if available and fresh, otherwise calculates and caches
   */
  async getPredictionsForFamilyGroup(familyGroupId: string): Promise<{ [itemName: string]: number }> {
    // Check memory cache first
    const cached = this.predictionCache.get(familyGroupId);
    const cacheTime = this.cacheTimestamps.get(familyGroupId);

    if (cached && cacheTime && Date.now() - cacheTime < this.CACHE_TTL) {
      return cached;
    }

    const generation = this.generations.get(familyGroupId) ?? 0;
    const epoch = this.epoch;

    // Check persistent storage cache
    const storedData = await AsyncStorage.getItem(this.STORAGE_KEY_PREFIX + familyGroupId);
    const cachedStorage = safeJsonParse<{ predictions: any; timestamp: number } | null>(storedData, null);
    // A damaged saved copy (no predictions object) is recalculated, never
    // handed to the list, which reads prices out of it.
    const usable = !!cachedStorage && typeof cachedStorage === 'object'
      && !!cachedStorage.predictions && typeof cachedStorage.predictions === 'object'
      && !Array.isArray(cachedStorage.predictions) && typeof cachedStorage.timestamp === 'number';
    if (usable && Date.now() - cachedStorage!.timestamp < this.CACHE_TTL
      && (this.generations.get(familyGroupId) ?? 0) === generation && this.epoch === epoch) {
      this.predictionCache.set(familyGroupId, cachedStorage!.predictions);
      this.cacheTimestamps.set(familyGroupId, cachedStorage!.timestamp);
      return cachedStorage!.predictions;
    }

    // Calculate fresh predictions
    const calcGeneration = this.generations.get(familyGroupId) ?? 0;
    const calcEpoch = this.epoch;
    const predictions = await this.calculatePredictions(familyGroupId);

    // Nothing to predict yet (no completed trip synced, or a read error):
    // don't keep the empty answer for 30 minutes — ask again next time.
    if (Object.keys(predictions).length === 0) {
      return predictions;
    }

    // invalidate() ran while this was calculating (new items, pull to
    // refresh): the answer is still the best this caller has, but it must not
    // be kept for 30 minutes over the fresher data.
    if ((this.generations.get(familyGroupId) ?? 0) !== calcGeneration || this.epoch !== calcEpoch) {
      return predictions;
    }

    // Update both caches
    this.predictionCache.set(familyGroupId, predictions);
    const timestamp = Date.now();
    this.cacheTimestamps.set(familyGroupId, timestamp);

    // Persist to storage (non-blocking)
    this.persistToStorage(familyGroupId, predictions, timestamp);

    return predictions;
  }

  /** Forget the cached predictions of a family (memory and saved copy), e.g. on pull to refresh. */
  async invalidate(familyGroupId: string): Promise<void> {
    this.generations.set(familyGroupId, (this.generations.get(familyGroupId) ?? 0) + 1);
    this.predictionCache.delete(familyGroupId);
    this.cacheTimestamps.delete(familyGroupId);
    try {
      await AsyncStorage.removeItem(this.STORAGE_KEY_PREFIX + familyGroupId);
    } catch {
      // The memory copy is gone; a stale saved copy only lasts until its TTL.
    }
  }

  /**
   * Sign-out: forget every family's predictions (memory and saved copies), so
   * the old account's prices never show for the next one. Never throws.
   */
  async clearAll(): Promise<void> {
    this.epoch++;
    this.predictionCache.clear();
    this.cacheTimestamps.clear();
    try {
      const keys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith(this.STORAGE_KEY_PREFIX));
      if (keys.length > 0) await AsyncStorage.removeMany(keys);
    } catch {
      // Memory is clear; a stale saved copy only lasts until its TTL.
    }
  }

  /**
   * Calculate price predictions from historical data
   * Optimized to minimize database queries
   */
  private async calculatePredictions(familyGroupId: string): Promise<{ [itemName: string]: number }> {
    try {
      // Get all completed lists for this family group (single query)
      const allLists = await ShoppingListManager.getAllLists(familyGroupId);
      const completedLists = allLists.filter(l => l.status === 'completed');

      if (completedLists.length === 0) {
        return {};
      }

      // Collect all items from completed lists in a single query
      const listIds = completedLists.map(l => l.id);
      const historicalItems = await LocalStorageManager.getItemsForLists(listIds);

      // Calculate average prices for each item name
      const priceMap: { [key: string]: number[] } = {};

      for (const item of historicalItems) {
        if (!item || !item.name || !item.price || item.price <= 0) {
          continue;
        }

        const itemName = item.name.toLowerCase().trim();
        if (!priceMap[itemName]) {
          priceMap[itemName] = [];
        }
        priceMap[itemName].push(item.price);
      }

      // Calculate weighted averages (recent prices weighted more heavily)
      const predictions: { [key: string]: number } = {};

      for (const itemName in priceMap) {
        const prices = priceMap[itemName];
        if (!prices || prices.length === 0) {
          continue;
        }

        // Simple average for now - could be enhanced with weighted average
        const average = prices.reduce((sum, price) => sum + price, 0) / prices.length;
        predictions[itemName] = Math.round(average * 100) / 100; // Round to 2 decimals
      }

      return predictions;
    } catch {
      return {}; // Return empty predictions on error
    }
  }

  /**
   * Persist predictions to AsyncStorage (non-blocking)
   */
  private async persistToStorage(
    familyGroupId: string,
    predictions: { [itemName: string]: number },
    timestamp: number
  ): Promise<void> {
    try {
      const data = JSON.stringify({ predictions, timestamp });
      await AsyncStorage.setItem(this.STORAGE_KEY_PREFIX + familyGroupId, data);
    } catch {
      // Non-critical error - predictions still work from memory
    }
  }
}

const pricePredictionService = PricePredictionService.getInstance();
onLocalSessionCleared(() => pricePredictionService.clearAll());
export default pricePredictionService;
