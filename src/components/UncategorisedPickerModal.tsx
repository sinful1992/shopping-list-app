import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import CategoryService, { Category, CategoryGroup } from '../services/CategoryService';
import ModalBottomSheet from './ModalBottomSheet';
import { RADIUS, SPACING, TYPOGRAPHY } from '../styles/theme';
import type { Theme } from '../styles/theme';
import { useTheme } from '../contexts/ThemeContext';
import { formatGBP } from '../utils/money';

export interface UncategorisedName {
  name: string;
  key: string;
  total: number;
  itemIds: string[];
}

interface Props {
  visible: boolean;
  /** Names with no category, largest £ first (analyticsAggregation, task 250). */
  names: UncategorisedName[];
  /** Saves one pick; a throw keeps the sheet on that name. */
  onPick: (entry: UncategorisedName, category: string) => Promise<void>;
  /** Closes the sheet; picked is how many names were set while it was open. */
  onClose: (picked: number) => void;
}

/**
 * "£X not categorised · tap to set" (task 250): one name at a time, the
 * picker's categories (Other included), Skip to leave a name for later.
 * Only a tap on a category writes anything; Skip and Done write nothing.
 */
const UncategorisedPickerModal: React.FC<Props> = ({ visible, names, onPick, onClose }) => {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // State is read from the render's closure, so two taps in one frame both
  // saw saving=false and wrote two picks (linus #18152). The ref is not.
  const busy = useRef(false);

  // A new opening (or a reloaded list) starts again at the largest name.
  useEffect(() => {
    if (visible) { setIndex(0); setPicked(0); setSaving(false); setError(null); busy.current = false; }
  }, [visible, names]);

  const groups = useMemo(() => {
    const map = new Map<CategoryGroup, Category[]>();
    for (const cat of CategoryService.getPickerCategories()) {
      const list = map.get(cat.group);
      if (list) list.push(cat);
      else map.set(cat.group, [cat]);
    }
    return [...map.entries()];
  }, []);

  const entry = index < names.length ? names[index] : null;
  const close = () => { if (!busy.current) onClose(picked); };

  const pick = async (category: string) => {
    if (!entry || busy.current) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      await onPick(entry, category);
      const nextPicked = picked + 1;
      setPicked(nextPicked);
      if (index + 1 >= names.length) onClose(nextPicked);
      else setIndex(index + 1);
    } catch (err: any) {
      setError(err?.message || 'Could not save that category');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const skip = () => {
    if (busy.current) return;
    if (index + 1 >= names.length) onClose(picked);
    else setIndex(index + 1);
  };

  if (!entry) return null;

  return (
    <ModalBottomSheet visible={visible} onClose={close}>
      <View style={styles.header}>
        <Text style={styles.counter}>{`${index + 1} of ${names.length} not categorised`}</Text>
        <Text style={styles.name} numberOfLines={2}>{entry.name}</Text>
        <Text style={styles.amount}>{formatGBP(entry.total)}</Text>
        <Text style={styles.hint}>Pick a category. It is remembered for this name.</Text>
        {error && <Text style={styles.error}>{error}</Text>}
      </View>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        {groups.map(([group, cats]) => (
          <View key={group}>
            <Text style={styles.groupLabel}>{group}</Text>
            <View style={styles.grid}>
              {cats.map(cat => (
                <TouchableOpacity
                  key={cat.id}
                  style={styles.cell}
                  onPress={() => pick(cat.id)}
                  disabled={saving}
                  accessibilityRole="button"
                  accessibilityLabel={cat.name}
                >
                  <Text style={styles.emoji}>{cat.icon}</Text>
                  <Text style={styles.cellText} numberOfLines={1}>{cat.name}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}
      </ScrollView>
      <View style={styles.footer}>
        {saving ? <ActivityIndicator color={theme.accent.blue} /> : <View />}
        <View style={styles.footerRight}>
          <TouchableOpacity style={styles.button} onPress={skip} disabled={saving}>
            <Text style={styles.buttonText}>Skip</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.button} onPress={close} disabled={saving}>
            <Text style={styles.buttonText}>Done</Text>
          </TouchableOpacity>
        </View>
      </View>
    </ModalBottomSheet>
  );
};

const createStyles = (theme: Theme) => StyleSheet.create({
  header: { paddingHorizontal: SPACING.xl, paddingTop: SPACING.md },
  counter: { fontSize: TYPOGRAPHY.fontSize.sm, color: theme.text.tertiary },
  name: { fontSize: 20, fontWeight: TYPOGRAPHY.fontWeight.bold, color: theme.text.primary, marginTop: SPACING.xs },
  amount: { fontSize: TYPOGRAPHY.fontSize.md, color: theme.text.secondary, marginTop: 2 },
  hint: { fontSize: TYPOGRAPHY.fontSize.sm, color: theme.text.secondary, marginTop: SPACING.sm },
  error: { fontSize: TYPOGRAPHY.fontSize.sm, color: theme.accent.red, marginTop: SPACING.xs },
  scroll: { flexShrink: 1 },
  content: { paddingHorizontal: SPACING.xl, paddingBottom: SPACING.md },
  groupLabel: {
    fontSize: TYPOGRAPHY.fontSize.sm,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
    color: theme.text.tertiary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: SPACING.md,
    marginBottom: SPACING.xs,
  },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  cell: {
    width: '48%',
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.md,
    borderRadius: RADIUS.medium,
    borderWidth: 1,
    borderColor: theme.border.medium,
    backgroundColor: theme.glass.subtle,
  },
  emoji: { fontSize: 18, marginRight: SPACING.sm },
  cellText: { flex: 1, fontSize: TYPOGRAPHY.fontSize.sm, color: theme.text.primary },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.md,
  },
  footerRight: { flexDirection: 'row', gap: SPACING.md },
  button: { paddingVertical: SPACING.sm, paddingHorizontal: SPACING.lg },
  buttonText: { fontSize: TYPOGRAPHY.fontSize.md, color: theme.accent.blue, fontWeight: TYPOGRAPHY.fontWeight.semibold },
});

export default UncategorisedPickerModal;
