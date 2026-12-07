/**
 * Task 242: drag-to-reorder lifted the row only sometimes (USER, phone + emulator).
 * The row's long press starts the drag; a pan that activated on its own 250 ms timer
 * cancelled that long press first. The pan must now activate only by hand, on a finger
 * move after the library reported the drag started, and stop doing so after it ended.
 */
import React from 'react';
import { act, create } from 'react-test-renderer';
import CategoryItemList from '../CategoryItemList';
import { Item } from '../../models/types';

const mockListProps: { current: any } = { current: null };
const mockPanCalls: { name: string; args: any[] }[] = [];
const mockTouchesMove: { current: ((e: any, m: any) => void) | null } = { current: null };

jest.mock('react-native-reorderable-list', () => ({
  NestedReorderableList: (props: any) => {
    mockListProps.current = props;
    return null;
  },
  useReorderableDrag: () => jest.fn(),
  reorderItems: jest.fn(),
}));
jest.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      const g: any = {};
      for (const name of ['activateAfterLongPress', 'manualActivation']) {
        g[name] = (...args: any[]) => { mockPanCalls.push({ name, args }); return g; };
      }
      g.onTouchesMove = (fn: any) => { mockPanCalls.push({ name: 'onTouchesMove', args: [] }); mockTouchesMove.current = fn; return g; };
      return g;
    },
  },
}));
jest.mock('react-native-reanimated', () => {
  const ReactActual = jest.requireActual('react');
  return { useSharedValue: (v: any) => ReactActual.useRef({ value: v }).current };
});
jest.mock('../AnimatedItemCard', () => ({ __esModule: true, default: () => null }));

const item = (id: string): Item => ({
  id, listId: 'l1', name: id, quantity: null, price: null, checked: false,
  createdBy: 'u1', createdAt: 1, updatedAt: 1, syncStatus: 'synced',
});

function render() {
  let r: any;
  act(() => {
    r = create(
      <CategoryItemList
        catItems={[item('a'), item('b')]}
        predictedPrices={{}}
        smartSuggestions={new Map()}
        isListLocked={false}
        onReorder={jest.fn()}
        onToggleItem={jest.fn()}
        onItemTap={jest.fn()}
        onIncrement={jest.fn()}
        onDecrement={jest.fn()}
      />,
    );
  });
  return r;
}

const move = () => {
  const manager = { activate: jest.fn(), fail: jest.fn() };
  mockTouchesMove.current!({}, manager);
  return manager;
};

beforeEach(() => {
  mockListProps.current = null;
  mockPanCalls.length = 0;
  mockTouchesMove.current = null;
});

test('the pan has no long-press timer of its own and activates by hand', () => {
  render();
  expect(mockPanCalls.find(c => c.name === 'activateAfterLongPress')).toBeUndefined();
  expect(mockPanCalls).toContainEqual({ name: 'manualActivation', args: [true] });
  expect(mockListProps.current.panGesture).toBeDefined();
});

test('a finger move before the drag started does not activate the pan (the long press can still fire)', () => {
  render();
  expect(move().activate).not.toHaveBeenCalled();
});

test('after the library reports the drag started, the next move activates the pan', () => {
  render();
  mockListProps.current.onDragStart({ index: 0 });
  expect(move().activate).toHaveBeenCalledTimes(1);
});

test('after the drag ended, moves no longer activate the pan (next touch is a plain press or scroll)', () => {
  render();
  mockListProps.current.onDragStart({ index: 1 });
  mockListProps.current.onDragEnd({ from: 1, to: 0 });
  expect(move().activate).not.toHaveBeenCalled();
});

test('a second drag after an ended one activates again', () => {
  render();
  mockListProps.current.onDragStart({ index: 0 });
  mockListProps.current.onDragEnd({ from: 0, to: 1 });
  mockListProps.current.onDragStart({ index: 1 });
  expect(move().activate).toHaveBeenCalledTimes(1);
});

test('the gesture and callbacks stay the same objects across re-renders', () => {
  const r = render();
  const first = mockListProps.current;
  act(() => { r.update(
    <CategoryItemList
      catItems={[item('a'), item('b'), item('c')]}
      predictedPrices={{}}
      smartSuggestions={new Map()}
      isListLocked={false}
      onReorder={jest.fn()}
      onToggleItem={jest.fn()}
      onItemTap={jest.fn()}
      onIncrement={jest.fn()}
      onDecrement={jest.fn()}
    />,
  ); });
  expect(mockListProps.current.panGesture).toBe(first.panGesture);
  expect(mockListProps.current.onDragStart).toBe(first.onDragStart);
  expect(mockListProps.current.onDragEnd).toBe(first.onDragEnd);
});
