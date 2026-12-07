/**
 * Task 241 (1): after a fresh sign-in, the open list reloads its predictions
 * once the completed trips' items have been pulled down.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { usePricePredictions, PREDICTION_DEBOUNCE_MS } from '../usePricePredictions';
import PricePredictionService from '../../../../services/PricePredictionService';
import PriceHistoryService from '../../../../services/PriceHistoryService';
import { ensureCompletedItemsBackfilled } from '../../../../services/analyticsItemBackfill';
import { Item } from '../../../../models/types';

jest.mock('../../../../services/PricePredictionService', () => ({
  __esModule: true,
  default: { getPredictionsForFamilyGroup: jest.fn(), invalidate: jest.fn() },
}));
jest.mock('../../../../services/PriceHistoryService', () => ({
  __esModule: true,
  default: { getSmartSuggestions: jest.fn() },
}));
jest.mock('../../../../services/analyticsItemBackfill', () => ({
  __esModule: true,
  ensureCompletedItemsBackfilled: jest.fn(),
}));

const predict = PricePredictionService.getPredictionsForFamilyGroup as jest.Mock;
const suggest = PriceHistoryService.getSmartSuggestions as jest.Mock;
const ensure = ensureCompletedItemsBackfilled as jest.Mock;

type HookResult = ReturnType<typeof usePricePredictions>;
interface Props { fgid: string | undefined; items: Item[] }

function render(initial: Props) {
  const result = { current: null as unknown as HookResult };
  const Harness = (p: Props) => { result.current = usePricePredictions(p.fgid, p.items); return null; };
  let r: ReactTestRenderer;
  act(() => { r = create(<Harness {...initial} />); });
  return {
    result,
    update: (p: Props) => act(() => { r.update(<Harness {...p} />); }),
    unmount: () => act(() => { r.unmount(); }),
  };
}

const item = (id: string, name: string): Item => ({
  id, listId: 'l1', name, quantity: null, price: null, checked: false,
  createdBy: 'u1', createdAt: 1, updatedAt: 1, syncStatus: 'synced',
});

async function flush() {
  await act(async () => { jest.advanceTimersByTime(PREDICTION_DEBOUNCE_MS + 1); });
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  jest.useFakeTimers();
  predict.mockReset();
  suggest.mockReset().mockResolvedValue(new Map());
  ensure.mockReset();
});
afterEach(() => jest.useRealTimers());

describe('usePricePredictions + completed-trip backfill', () => {
  it('fresh sign-in: £0 at first, then the predicted price once the backfill brings items', async () => {
    const run = deferred<{ fetched: number }>();
    ensure.mockReturnValue(run.promise);
    predict.mockResolvedValueOnce({}).mockResolvedValueOnce({ 'baking potatoes 2kg': 1.85 });

    const h = render({ fgid: 'fam', items: [item('a', 'Baking Potatoes 2kg')] });
    await flush();
    expect(h.result.current.predictedPrices).toEqual({});

    run.resolve({ fetched: 3 });
    await flush();
    expect(ensure).toHaveBeenCalledWith('fam');
    expect(predict).toHaveBeenCalledTimes(2);
    expect(h.result.current.predictedPrices).toEqual({ 'baking potatoes 2kg': 1.85 });
  });

  it('nothing fetched: no extra reload', async () => {
    ensure.mockResolvedValue({ fetched: 0 });
    predict.mockResolvedValue({ milk: 1 });
    render({ fgid: 'fam', items: [item('a', 'Milk')] });
    await flush();
    expect(predict).toHaveBeenCalledTimes(1);
  });

  it('no family id yet: no backfill until it arrives', async () => {
    ensure.mockResolvedValue({ fetched: 0 });
    predict.mockResolvedValue({});
    const h = render({ fgid: undefined, items: [item('a', 'Milk')] });
    await flush();
    expect(ensure).not.toHaveBeenCalled();
    h.update({ fgid: 'fam', items: [item('a', 'Milk')] });
    await flush();
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('unmounted before the backfill ends: no reload, no state update', async () => {
    const run = deferred<{ fetched: number }>();
    ensure.mockReturnValue(run.promise);
    predict.mockResolvedValue({});
    const h = render({ fgid: 'fam', items: [item('a', 'Milk')] });
    await flush();
    h.unmount();
    run.resolve({ fetched: 5 });
    await flush();
    expect(predict).toHaveBeenCalledTimes(1);
  });

  it('family switched before the old backfill ends: the old result does not reload the new family', async () => {
    const oldRun = deferred<{ fetched: number }>();
    ensure.mockImplementation((f: string) => (f === 'old' ? oldRun.promise : Promise.resolve({ fetched: 0 })));
    predict.mockResolvedValue({});
    const h = render({ fgid: 'old', items: [item('a', 'Milk')] });
    await flush();
    h.update({ fgid: 'new', items: [item('a', 'Milk')] });
    await flush();
    const before = predict.mock.calls.length;
    oldRun.resolve({ fetched: 4 });
    await flush();
    expect(predict.mock.calls.length).toBe(before);
  });

  it('item edits that keep the names do not re-run the backfill', async () => {
    ensure.mockResolvedValue({ fetched: 0 });
    predict.mockResolvedValue({});
    const h = render({ fgid: 'fam', items: [item('a', 'Milk')] });
    await flush();
    h.update({ fgid: 'fam', items: [{ ...item('a', 'Milk'), checked: true }] });
    await flush();
    expect(ensure).toHaveBeenCalledTimes(1);
  });
});
