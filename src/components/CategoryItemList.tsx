import React, { memo, useCallback, useMemo } from 'react';
import {
  NestedReorderableList,
  useReorderableDrag,
  reorderItems,
  ReorderableListReorderEvent,
} from 'react-native-reorderable-list';
import { Gesture, type PanGesture } from 'react-native-gesture-handler';
import { useSharedValue } from 'react-native-reanimated';
import AnimatedItemCard from './AnimatedItemCard';
import { Item } from '../models/types';

// Drag wrapper — must be a real component because useReorderableDrag is a hook.
// Renders children as a render prop, passing drag() so AnimatedItemCard can
// attach it to its own inner touchable (avoiding nested-touchable conflicts).
interface DraggableItemRowProps {
  isListLocked: boolean;
  children: (drag: (() => void) | undefined) => React.ReactNode;
}
const DraggableItemRow: React.FC<DraggableItemRowProps> = ({ isListLocked, children }) => {
  const drag = useReorderableDrag();
  return <>{children(!isListLocked ? drag : undefined)}</>;
};

/**
 * The row's long press (TouchableOpacity delayLongPress) starts the drag; the pan only
 * moves it. The pan activates by hand, on the first finger move after the drag started,
 * instead of on its own 250 ms timer: an active pan cancels the touchable, so when the
 * two timers raced the pan usually won and the row never lifted.
 */
export function useDragAfterLongPressPan() {
  const dragStarted = useSharedValue(false);
  // reorderable-list 0.18 types panGesture as gesture-handler 3's PanGesture,
  // but builds and composes it with the legacy Gesture.Pan() API itself, so the
  // legacy builder is what it needs at runtime.
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .manualActivation(true)
        .onTouchesMove((_e, manager) => {
          'worklet';
          if (dragStarted.value) {
            manager.activate();
          }
        }) as unknown as PanGesture,
    [dragStarted],
  );
  const onDragStart = useCallback(() => {
    'worklet';
    dragStarted.value = true;
  }, [dragStarted]);
  const onDragEnd = useCallback(() => {
    'worklet';
    dragStarted.value = false;
  }, [dragStarted]);
  return { panGesture, onDragStart, onDragEnd };
}

interface CategoryItemListProps {
  catItems: Item[];
  predictedPrices: Record<string, number>;
  smartSuggestions: Map<string, { bestStore: string; bestPrice: number; savings: number }>;
  storeName?: string;
  isListLocked: boolean;
  onReorder: (items: Item[]) => void;
  onToggleItem: (id: string) => void;
  onItemTap: (item: Item, focusField?: 'name' | 'price' | 'measurement') => void;
  onIncrement: (id: string) => void;
  onDecrement: (id: string) => void;
}

/**
 * One category's reorderable item list inside ListDetailScreen.
 * Kept memo'd: re-renders only when its own category's slice changes.
 */
const CategoryItemList = memo(({
  catItems,
  predictedPrices,
  smartSuggestions,
  storeName,
  isListLocked,
  onReorder,
  onToggleItem,
  onItemTap,
  onIncrement,
  onDecrement,
}: CategoryItemListProps) => {
  const { panGesture, onDragStart, onDragEnd } = useDragAfterLongPressPan();
  return (
    <NestedReorderableList
      panGesture={panGesture}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      data={catItems}
      keyExtractor={(item: Item) => item.id}
      onReorder={({ from, to }: ReorderableListReorderEvent) => onReorder(reorderItems(catItems, from, to))}
      renderItem={({ item, index }: { item: Item; index: number }) => {
        const itemPrice = item.price ?? (item.name ? predictedPrices[item.name.toLowerCase()] : undefined) ?? 0;
        const isPredicted = !item.price && !!item.name && !!predictedPrices[item.name.toLowerCase()];
        const suggestion = item.name ? smartSuggestions.get(item.name.toLowerCase()) : undefined;
        const showSuggestion = !!suggestion && !item.checked && storeName !== suggestion.bestStore;
        return (
          <DraggableItemRow isListLocked={isListLocked}>
            {(drag) => (
              <AnimatedItemCard
                key={item.id}
                index={index}
                item={item}
                itemPrice={itemPrice}
                isPredicted={isPredicted}
                showSuggestion={showSuggestion}
                suggestion={suggestion}
                isListLocked={isListLocked}
                onDrag={drag}
                onToggleItem={() => !isListLocked && onToggleItem(item.id)}
                onItemTap={(focusField) => onItemTap(item, focusField)}
                onIncrement={onIncrement}
                onDecrement={onDecrement}
              />
            )}
          </DraggableItemRow>
        );
      }}
    />
  );
});

export default CategoryItemList;
