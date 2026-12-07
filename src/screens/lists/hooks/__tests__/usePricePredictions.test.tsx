import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { itemNamesKey, usePricePredictions, PREDICTION_DEBOUNCE_MS } from '../usePricePredictions';
import PricePredictionService from '../../../../services/PricePredictionService';
import PriceHistoryService from '../../../../services/PriceHistoryService';
import { Item } from '../../../../models/types';

jest.mock('../../../../services/PricePredictionService', () => ({
  __esModule: true,
  default: { getPredictionsForFamilyGroup: jest.fn(), invalidate: jest.fn() },
}));
jest.mock('../../../../services/analyticsItemBackfill', () => ({
  __esModule: true,
  ensureCompletedItemsBackfilled: jest.fn(() => Promise.resolve({ fetched: 0 })),
}));
jest.mock('../../../../services/PriceHistoryService', () => ({
  __esModule: true,
  default: { getSmartSuggestions: jest.fn() },
}));

const predictMock = PricePredictionService.getPredictionsForFamilyGroup as jest.Mock;
const invalidateMock = PricePredictionService.invalidate as jest.Mock;
const suggestMock = PriceHistoryService.getSmartSuggestions as jest.Mock;

type HookResult = ReturnType<typeof usePricePredictions>;
interface Props { fgid: string | undefined; items: Item[]; onLoaded?: (p: Record<string, number>) => void }

function render(initial: Props) {
  const result = { current: null as unknown as HookResult };
  const Harness = (p: Props) => {
    result.current = usePricePredictions(p.fgid, p.items, p.onLoaded);
    return null;
  };
  let renderer: ReactTestRenderer;
  act(() => { renderer = create(<Harness {...initial} />); });
  return {
    result,
    update: (p: Props) => act(() => { renderer.update(<Harness {...p} />); }),
    unmount: () => act(() => { renderer.unmount(); }),
  };
}

const item = (id: string, name: string, extra: Partial<Item> = {}): Item => ({
  id, listId: 'l1', name, quantity: null, price: null, checked: false,
  createdBy: 'u1', createdAt: 1, updatedAt: 1, syncStatus: 'synced', ...extra,
});

async function settle() {
  await act(async () => { jest.advanceTimersByTime(PREDICTION_DEBOUNCE_MS + 1); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

describe('usePricePredictions', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    predictMock.mockReset().mockResolvedValue({ milk: 1.25, bread: 0.9 });
    suggestMock.mockReset().mockResolvedValue(new Map());
    invalidateMock.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => jest.useRealTimers());

  // The reported bug: items arrive before the list (family id) → no prices until pull-to-refresh.
  it('loads once the family id arrives after the items', async () => {
    const h = render({ fgid: undefined, items: [item('a', 'Milk')] });
    await settle();
    expect(predictMock).not.toHaveBeenCalled();
    h.update({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    expect(predictMock).toHaveBeenCalledWith('fg1');
    expect(h.result.current.predictedPrices).toEqual({ milk: 1.25, bread: 0.9 });
  });

  it('loads once the items arrive after the family id', async () => {
    const h = render({ fgid: 'fg1', items: [] });
    await settle();
    expect(predictMock).not.toHaveBeenCalled();
    h.update({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(h.result.current.predictedPrices.milk).toBe(1.25);
  });

  it('reloads suggestions when a new item name is added', async () => {
    const h = render({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    h.update({ fgid: 'fg1', items: [item('a', 'Milk'), item('b', 'Bread')] });
    await settle();
    expect(predictMock).toHaveBeenCalledTimes(2);
    expect(suggestMock).toHaveBeenLastCalledWith('fg1', ['Milk', 'Bread']);
  });

  it('does not reload on check, quantity or price echoes (same names)', async () => {
    const h = render({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    h.update({ fgid: 'fg1', items: [item('a', 'Milk', { checked: true, quantity: '2', price: 3, updatedAt: 9 })] });
    await settle();
    h.update({ fgid: 'fg1', items: [item('a', ' milk ', { updatedAt: 10 })] });
    await settle();
    expect(predictMock).toHaveBeenCalledTimes(1);
  });

  it('debounces a burst of additions into one load', async () => {
    const h = render({ fgid: 'fg1', items: [item('a', 'A')] });
    for (let i = 0; i < 20; i++) {
      h.update({ fgid: 'fg1', items: [item('a', 'A'), item(`x${i}`, `X${i}`)] });
      await act(async () => { jest.advanceTimersByTime(50); });
    }
    await settle();
    expect(predictMock).toHaveBeenCalledTimes(1);
  });

  it('drops a slow older result when a newer load finished first', async () => {
    let resolveOld!: (v: Record<string, number>) => void;
    predictMock.mockImplementationOnce(() => new Promise(r => { resolveOld = r; }));
    predictMock.mockResolvedValueOnce({ fresh: 2 });
    const h = render({ fgid: 'fg1', items: [item('a', 'A')] });
    await settle();
    h.update({ fgid: 'fg1', items: [item('a', 'A'), item('b', 'B')] });
    await settle();
    await act(async () => { resolveOld({ stale: 1 }); await Promise.resolve(); });
    expect(h.result.current.predictedPrices).toEqual({ fresh: 2 });
  });

  it('never sets state after unmount', async () => {
    let resolve!: (v: Record<string, number>) => void;
    predictMock.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const onLoaded = jest.fn();
    const h = render({ fgid: 'fg1', items: [item('a', 'A')], onLoaded });
    await settle();
    h.unmount();
    await act(async () => { resolve({ a: 1 }); await Promise.resolve(); });
    expect(onLoaded).not.toHaveBeenCalled();
  });

  it('clears prices when the service fails', async () => {
    predictMock.mockRejectedValueOnce(new Error('db'));
    const h = render({ fgid: 'fg1', items: [item('a', 'A')] });
    await settle();
    expect(h.result.current.predictedPrices).toEqual({});
    expect(h.result.current.smartSuggestions.size).toBe(0);
  });

  it('a failed suggestions read keeps the predicted prices (linus #17452)', async () => {
    suggestMock.mockRejectedValueOnce(new Error('history'));
    const h = render({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    expect(h.result.current.predictedPrices.milk).toBe(1.25);
    expect(h.result.current.smartSuggestions.size).toBe(0);
  });

  it('hands fresh predictions to onLoaded (stats recompute)', async () => {
    const onLoaded = jest.fn();
    render({ fgid: 'fg1', items: [item('a', 'Milk')], onLoaded });
    await settle();
    expect(onLoaded).toHaveBeenCalledWith({ milk: 1.25, bread: 0.9 });
  });

  it('reload(true) clears the cache first (pull to refresh sees a trip finished on another phone)', async () => {
    const h = render({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    expect(invalidateMock).not.toHaveBeenCalled();
    const order: string[] = [];
    invalidateMock.mockImplementationOnce(async () => { order.push('invalidate'); });
    predictMock.mockImplementationOnce(async () => { order.push('predict'); return { milk: 2 }; });
    await act(async () => { await h.result.current.reload(true); });
    expect(order).toEqual(['invalidate', 'predict']);
    expect(h.result.current.predictedPrices.milk).toBe(2);
  });

  it('reload() works on demand (pull to refresh)', async () => {
    const h = render({ fgid: 'fg1', items: [item('a', 'Milk')] });
    await settle();
    await act(async () => { await h.result.current.reload(); });
    expect(predictMock).toHaveBeenCalledTimes(2);
  });

  it('itemNamesKey ignores order, case, spaces, blanks and duplicates', () => {
    expect(itemNamesKey([item('1', 'B'), item('2', 'a '), item('3', 'A'), item('4', '')]))
      .toBe(itemNamesKey([item('5', 'a'), item('6', 'b')]));
    expect(itemNamesKey([])).toBe('');
  });
});
