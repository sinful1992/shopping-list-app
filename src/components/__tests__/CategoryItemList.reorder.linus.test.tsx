/**
 * Task 241 (3): drag-to-reorder wiring of a category's item list, pinned
 * before the RN 0.88 / gesture-handler 3 upgrade. The native drag itself is an
 * AVD check; these pin what our code does with the library's events: the
 * long-press pan gesture, drag handed to unlocked rows only, and the order
 * passed up from the library's reorder event (using the library's own
 * reorderItems, so a semantic change there fails here).
 */
import React from 'react';
import { act, create } from 'react-test-renderer';
import CategoryItemList from '../CategoryItemList';
import { Item } from '../../models/types';

const mockListProps: { current: any } = { current: null };
const mockCardProps: any[] = [];
const mockDrag = jest.fn();
const mockActivateAfterLongPress = jest.fn();
let mockPanCount = 0;

jest.mock('react-native-reorderable-list', () => {
  const ReactActual = jest.requireActual('react');
  return {
    NestedReorderableList: (props: any) => {
      mockListProps.current = props;
      return ReactActual.createElement(
        ReactActual.Fragment,
        null,
        props.data.map((item: any, index: number) =>
          ReactActual.createElement(ReactActual.Fragment, { key: props.keyExtractor(item) }, props.renderItem({ item, index })),
        ),
      );
    },
    useReorderableDrag: () => mockDrag,
    reorderItems: jest.requireActual('react-native-reorderable-list/lib/commonjs/utils').reorderItems,
  };
});
jest.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      mockPanCount++;
      const g: any = {
        activateAfterLongPress: (ms: number) => { mockActivateAfterLongPress(ms); return g; },
        manualActivation: () => g,
        onTouchesMove: () => g,
      };
      return g;
    },
  },
}));
jest.mock('react-native-reanimated', () => {
  const ReactActual = jest.requireActual('react');
  return { useSharedValue: (v: any) => ReactActual.useRef({ value: v }).current };
});
jest.mock('../AnimatedItemCard', () => ({
  __esModule: true,
  default: (props: any) => { mockCardProps.push(props); return null; },
}));

const item = (id: string, extra: Partial<Item> = {}): Item => ({
  id, listId: 'l1', name: id, quantity: null, price: null, checked: false,
  createdBy: 'u1', createdAt: 1, updatedAt: 1, syncStatus: 'synced', ...extra,
});

function render(over: Partial<React.ComponentProps<typeof CategoryItemList>> = {}) {
  const props: React.ComponentProps<typeof CategoryItemList> = {
    catItems: [item('a'), item('b'), item('c'), item('d')],
    predictedPrices: {},
    smartSuggestions: new Map(),
    isListLocked: false,
    onReorder: jest.fn(),
    onToggleItem: jest.fn(),
    onItemTap: jest.fn(),
    onIncrement: jest.fn(),
    onDecrement: jest.fn(),
    ...over,
  };
  let r: any;
  act(() => { r = create(<CategoryItemList {...props} />); });
  return { props, r };
}

const ids = (items: Item[]) => items.map(i => i.id);

beforeEach(() => {
  mockListProps.current = null;
  mockCardProps.length = 0;
  mockDrag.mockClear();
  mockActivateAfterLongPress.mockClear();
  mockPanCount = 0;
});

describe('CategoryItemList drag reorder', () => {
  it('the pan has no long-press timer of its own (the row long press starts the drag, task 242)', () => {
    render();
    expect(mockActivateAfterLongPress).not.toHaveBeenCalled();
    expect(mockListProps.current.panGesture).toBeDefined();
  });

  it('keeps one gesture object across re-renders (a new one mid-drag would cancel it)', () => {
    const { props, r } = render();
    const first = mockListProps.current.panGesture;
    act(() => { r.update(<CategoryItemList {...props} predictedPrices={{ a: 1 }} />); });
    expect(mockListProps.current.panGesture).toBe(first);
    expect(mockPanCount).toBe(1);
  });

  it('moving down: the order passed up is the library\'s reorderItems result', () => {
    const { props } = render();
    act(() => { mockListProps.current.onReorder({ from: 0, to: 2 }); });
    expect(ids((props.onReorder as jest.Mock).mock.calls[0][0])).toEqual(['b', 'c', 'a', 'd']);
  });

  it('moving up, to the first and to the last place', () => {
    const { props } = render();
    const onReorder = props.onReorder as jest.Mock;
    act(() => { mockListProps.current.onReorder({ from: 3, to: 0 }); });
    act(() => { mockListProps.current.onReorder({ from: 0, to: 3 }); });
    expect(ids(onReorder.mock.calls[0][0])).toEqual(['d', 'a', 'b', 'c']);
    expect(ids(onReorder.mock.calls[1][0])).toEqual(['b', 'c', 'd', 'a']);
  });

  it('a drop on the same place passes the same order and does not mutate the input', () => {
    const catItems = [item('a'), item('b')];
    const { props } = render({ catItems });
    act(() => { mockListProps.current.onReorder({ from: 1, to: 1 }); });
    expect(ids((props.onReorder as jest.Mock).mock.calls[0][0])).toEqual(['a', 'b']);
    expect(ids(catItems)).toEqual(['a', 'b']);
  });

  it('items keep their fields (price, checked) through a reorder', () => {
    const { props } = render({ catItems: [item('a', { price: 1.5, checked: true }), item('b')] });
    act(() => { mockListProps.current.onReorder({ from: 0, to: 1 }); });
    const moved = (props.onReorder as jest.Mock).mock.calls[0][0][1];
    expect(moved).toMatchObject({ id: 'a', price: 1.5, checked: true });
  });

  it('unlocked rows get the drag handle; locked rows get none', () => {
    render();
    expect(mockCardProps.every(p => p.onDrag === mockDrag)).toBe(true);
    mockCardProps.length = 0;
    render({ isListLocked: true });
    expect(mockCardProps.length).toBe(4);
    expect(mockCardProps.every(p => p.onDrag === undefined)).toBe(true);
  });

  it('rows are keyed by item id (stable keys across a reorder)', () => {
    render();
    expect(mockListProps.current.keyExtractor(item('x'))).toBe('x');
  });

  it('a locked list does not toggle items', () => {
    const { props } = render({ isListLocked: true });
    mockCardProps[0].onToggleItem();
    expect(props.onToggleItem).not.toHaveBeenCalled();
  });

  it('a single-item and an empty category render without errors', () => {
    render({ catItems: [item('only')] });
    expect(mockCardProps.length).toBe(1);
    mockCardProps.length = 0;
    render({ catItems: [] });
    expect(mockCardProps.length).toBe(0);
  });
});
