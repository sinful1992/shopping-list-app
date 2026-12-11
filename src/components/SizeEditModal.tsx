import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import type { TextInputInstance } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { Item } from '../models/types';
import CategoryService from '../services/CategoryService';
import ModalBottomSheet from './ModalBottomSheet';
import { parseCombinedInput } from '../utils/measurement';
import { useAlert } from '../contexts/AlertContext';
import { RADIUS, SPACING, TYPOGRAPHY, NUMERIC } from '../styles/theme';
import type { Theme } from '../styles/theme';
import { useTheme } from '../contexts/ThemeContext';
import { formatGBP } from '../utils/money';

// Accent is a token name, not a hex: these render as text, and a pinned
// dark-theme hex is unreadable on a light card.
const UNIT_GROUPS: Array<{ label: string; units: string[]; accent: 'blue' | 'purple' }> = [
  { label: 'Volume', units: ['ml', 'L'], accent: 'blue' },
  { label: 'Weight', units: ['g', 'kg'], accent: 'purple' },
];

interface SizeEditModalProps {
  visible: boolean;
  item: Item | null;
  onClose: () => void;
  onSave: (
    itemId: string,
    updates: { measurementUnit?: string | null; measurementValue?: number | null },
  ) => Promise<void>;
}

const SizeEditModal: React.FC<SizeEditModalProps> = ({ visible, item, onClose, onSave }) => {
  const { showAlert } = useAlert();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [combinedInput, setCombinedInput] = useState('');
  const [measurementUnit, setMeasurementUnit] = useState<string | null>(null);
  const [measurementValueText, setMeasurementValueText] = useState('');
  const inputRef = useRef<TextInputInstance>(null);
  const originalUnitRef = useRef<string | null>(null);

  useEffect(() => {
    if (item) {
      setMeasurementUnit(item.measurementUnit ?? null);
      setMeasurementValueText(item.measurementValue != null ? item.measurementValue.toString() : '');
      if (item.measurementUnit && item.measurementValue != null) {
        setCombinedInput(`${item.measurementValue}${item.measurementUnit}`);
      } else {
        setCombinedInput('');
      }
      originalUnitRef.current = item.measurementUnit ?? null;
    }
  }, [item]);

  useEffect(() => {
    if (visible) {
      const id = setTimeout(() => inputRef.current?.focus(), 100);
      return () => clearTimeout(id);
    }
  }, [visible]);

  const handleCombinedInputChange = (text: string) => {
    setCombinedInput(text);
    const parsed = parseCombinedInput(text);
    if (parsed) {
      setMeasurementUnit(parsed.unit);
      setMeasurementValueText(parsed.value.toString());
    } else if (text.trim() === '') {
      setMeasurementUnit(null);
      setMeasurementValueText('');
    } else if (measurementUnit) {
      const num = parseFloat(text.trim());
      if (!isNaN(num)) {
        setMeasurementValueText(num.toString());
      }
    }
  };

  const handleSave = async () => {
    if (!item) return;
    try {
      const measurementValue = measurementValueText.trim() ? parseFloat(measurementValueText) : null;
      await onSave(item.id, { measurementUnit, measurementValue });
      onClose();
    } catch (error: any) {
      showAlert('Error', error.message || 'Failed to save measurement', undefined, { icon: 'error' });
    }
  };

  const handleClear = async () => {
    if (!item) return;
    try {
      await onSave(item.id, { measurementUnit: null, measurementValue: null });
      onClose();
    } catch (error: any) {
      showAlert('Error', error.message || 'Failed to clear measurement', undefined, { icon: 'error' });
    }
  };

  if (!item) return null;

  const category = item.category ? CategoryService.getCategory(item.category) : null;
  const hasExistingMeasurement = originalUnitRef.current !== null;

  const saveLabel = (measurementUnit && measurementValueText.trim())
    ? `Set ${measurementValueText.trim()}${measurementUnit}`
    : 'Done';

  return (
    <ModalBottomSheet visible={visible} onClose={onClose}>
      <View style={styles.contextRow}>
        <Text style={styles.contextEmoji}>{category?.icon ?? '📦'}</Text>
        <Text style={styles.contextName} numberOfLines={1}>{item.name}</Text>
        {item.price != null && (
          <Text style={styles.contextPrice}>{formatGBP(item.price)}</Text>
        )}
      </View>

      <View style={styles.content}>
        <View style={styles.inputRow}>
          <TextInput
            ref={inputRef}
            style={styles.input}
            value={combinedInput}
            onChangeText={handleCombinedInputChange}
            placeholder="e.g. 500ml, 1.5kg"
            placeholderTextColor={theme.text.tertiary}
            autoCapitalize="none"
          />
          {measurementUnit && (
            <View style={[
              styles.unitBadge,
              UNIT_GROUPS[0].units.includes(measurementUnit ?? '') ? styles.unitBadgeBlue : styles.unitBadgePurple,
            ]}>
              <Text style={[
                styles.unitBadgeText,
                UNIT_GROUPS[0].units.includes(measurementUnit ?? '') ? styles.unitBadgeTextBlue : styles.unitBadgeTextPurple,
              ]}>
                {measurementUnit}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.pillGroups}>
          {UNIT_GROUPS.map(group => {
            const groupColor = theme.accent[group.accent];
            return (
            <View key={group.label} style={styles.pillGroup}>
              <Text style={[styles.pillGroupLabel, { color: groupColor }]}>{group.label}</Text>
              <View style={styles.pillRow}>
                {group.units.map(unit => (
                  <TouchableOpacity
                    key={unit}
                    style={[
                      styles.pill,
                      measurementUnit === unit && { borderColor: groupColor, backgroundColor: `${groupColor}20` },
                    ]}
                    onPress={() => {
                      const newUnit = measurementUnit === unit ? null : unit;
                      setMeasurementUnit(newUnit);
                      if (!newUnit) {
                        setMeasurementValueText('');
                        setCombinedInput('');
                      } else if (measurementValueText) {
                        setCombinedInput(`${measurementValueText}${newUnit}`);
                      } else {
                        const num = parseFloat(combinedInput.trim());
                        if (!isNaN(num)) {
                          setMeasurementValueText(num.toString());
                          setCombinedInput(`${num}${newUnit}`);
                        }
                      }
                    }}
                  >
                    <Text style={[
                      styles.pillText,
                      measurementUnit === unit && { color: groupColor, fontWeight: TYPOGRAPHY.fontWeight.semibold },
                    ]}>
                      {unit}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
            );
          })}
        </View>
      </View>

      <View style={styles.footer}>
        {hasExistingMeasurement && (
          <TouchableOpacity style={styles.clearButton} onPress={handleClear}>
            <Text style={styles.clearText}>Clear</Text>
          </TouchableOpacity>
        )}
        <View style={styles.footerRight}>
          <TouchableOpacity style={styles.cancelButton} onPress={onClose}>
            <Text style={styles.cancelText}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={handleSave}>
            <LinearGradient
              colors={[theme.gradient.buttonStart, theme.gradient.buttonEnd]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={styles.saveButton}
            >
              <Text style={styles.saveText}>{saveLabel}</Text>
            </LinearGradient>
          </TouchableOpacity>
        </View>
      </View>
    </ModalBottomSheet>
  );
};

const createStyles = (theme: Theme) => StyleSheet.create({
  contextRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SPACING.xl,
    paddingTop: SPACING.md,
    paddingBottom: SPACING.sm,
    gap: SPACING.sm,
  },
  contextEmoji: {
    fontSize: 20,
  },
  contextName: {
    flex: 1,
    fontSize: TYPOGRAPHY.fontSize.lg,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
    color: theme.text.primary,
  },
  contextPrice: {
    ...NUMERIC,
    fontSize: TYPOGRAPHY.fontSize.md,
    color: theme.text.secondary,
  },
  content: {
    paddingHorizontal: SPACING.xl,
    paddingBottom: SPACING.md,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: SPACING.md,
  },
  input: {
    flex: 1,
    backgroundColor: theme.glass.subtle,
    borderWidth: 1.5,
    borderColor: theme.border.medium,
    borderRadius: RADIUS.large,
    color: theme.text.primary,
    padding: 14,
    fontSize: TYPOGRAPHY.fontSize.lg,
  },
  unitBadge: {
    marginLeft: SPACING.sm,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs,
    borderRadius: RADIUS.medium,
  },
  unitBadgeBlue: {
    backgroundColor: theme.accent.blueSubtle,
    borderWidth: 1,
    borderColor: theme.accent.blueDim,
  },
  unitBadgePurple: {
    backgroundColor: theme.accent.purpleSubtle,
    borderWidth: 1,
    borderColor: theme.accent.purpleDim,
  },
  unitBadgeText: {
    fontSize: TYPOGRAPHY.fontSize.md,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
  },
  unitBadgeTextBlue: {
    color: theme.accent.blue,
  },
  unitBadgeTextPurple: {
    color: theme.accent.purple,
  },
  pillGroups: {
    flexDirection: 'row',
    gap: SPACING.md,
    flexWrap: 'wrap',
    alignItems: 'flex-start',
  },
  pillGroup: {
    flex: 1,
  },
  pillGroupLabel: {
    fontSize: TYPOGRAPHY.fontSize.sm,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
    marginBottom: SPACING.xs,
  },
  pillRow: {
    flexDirection: 'row',
    gap: SPACING.sm,
  },
  pill: {
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.sm,
    borderRadius: RADIUS.medium,
    borderWidth: 1,
    borderColor: theme.border.medium,
    backgroundColor: 'transparent',
  },
  pillText: {
    fontSize: TYPOGRAPHY.fontSize.md,
    color: theme.text.secondary,
    fontWeight: TYPOGRAPHY.fontWeight.medium,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: SPACING.xl,
    paddingTop: SPACING.lg,
    borderTopWidth: 1,
    borderTopColor: theme.border.medium,
  },
  clearButton: {
    backgroundColor: theme.accent.redSubtle,
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.md,
    // Matches Cancel and Save — see DetailsEditModal.deleteButton.
    borderRadius: RADIUS.large,
    borderWidth: 1,
    borderColor: theme.accent.redDim,
  },
  clearText: {
    color: theme.accent.red,
    fontSize: TYPOGRAPHY.fontSize.lg,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
  },
  footerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
    marginLeft: 'auto',
  },
  cancelButton: {
    backgroundColor: theme.glass.subtle,
    borderWidth: 1,
    borderColor: theme.border.medium,
    borderRadius: RADIUS.large,
    paddingVertical: SPACING.md,
    paddingHorizontal: SPACING.lg,
  },
  cancelText: {
    color: theme.text.primary,
    fontSize: TYPOGRAPHY.fontSize.lg,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
  },
  saveButton: {
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.md,
    borderRadius: RADIUS.large,
  },
  // Sits on the button gradient, not on the sheet, so it takes the on-accent
  // ink. text.primary inverts with the surface and failed both themes.
  saveText: {
    color: theme.text.onAccent,
    fontSize: TYPOGRAPHY.fontSize.lg,
    fontWeight: TYPOGRAPHY.fontWeight.semibold,
  },
});

export default SizeEditModal;
