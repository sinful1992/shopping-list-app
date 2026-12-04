import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Icon from 'react-native-vector-icons/Ionicons';
import { getAuth } from '@react-native-firebase/auth';
import { useAlert } from '../../contexts/AlertContext';
import { useTheme } from '../../contexts/ThemeContext';
import type { Theme } from '../../styles/theme';
import { HIT_SLOP } from '../../styles/theme';
import { useBottomInset } from '../../hooks/useBottomInset';
import {
  ActivityEntry, CONNECTOR_SCOPES, ConnectorGrant, ConnectorScope, GrantScopesError, SCOPE_LABELS,
  createScopeQueue, describeActivity, disconnectAll, disconnectGrant, formatWhen, scopesWithout,
  setGrantScopes, subscribeActivity, subscribeGrants,
} from '../../services/ConnectorGrants';

const errorText = (e: unknown) =>
  e instanceof GrantScopesError ? e.message : 'Something went wrong. Try again.';

/**
 * Settings → Connected apps. One card per Claude connection: its permissions (untick only), dates, Disconnect;
 * Disconnect all; and the activity log.
 */
const ConnectedAppsScreen = () => {
  const { theme } = useTheme();
  const { showAlert } = useAlert();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const bottomInset = useBottomInset();
  const uid = getAuth().currentUser?.uid ?? null;

  const [grants, setGrants] = useState<ConnectorGrant[] | null>(null);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [loadError, setLoadError] = useState(false);
  // Unticks the server hasn't confirmed yet. Scopes only ever shrink, so the screen shows grant ∩ wanted.
  const [wanted, setWanted] = useState<Record<string, ConnectorScope[]>>({});
  const [disconnecting, setDisconnecting] = useState<Record<string, boolean>>({});
  const [disconnectingAll, setDisconnectingAll] = useState(false);

  const queue = useRef(createScopeQueue(
    (gid, scopes) => setGrantScopes(gid, scopes),
    (gid, e) => {
      setWanted(w => { const n = { ...w }; delete n[gid]; return n; });
      showAlert('Could not change permissions', errorText(e), undefined, { icon: 'error' });
    },
  )).current;

  useEffect(() => {
    if (!uid) return undefined;
    const offGrants = subscribeGrants(uid, g => { setGrants(g); setLoadError(false); }, () => setLoadError(true));
    const offActivity = subscribeActivity(uid, setActivity, () => setActivity([]));
    return () => { offGrants(); offActivity(); };
  }, [uid]);

  const shownScopes = (g: ConnectorGrant): ConnectorScope[] => {
    const w = wanted[g.gid];
    return w ? g.scopes.filter(s => w.includes(s)) : g.scopes;
  };

  const runDisconnect = async (g: ConnectorGrant) => {
    if (!uid) return;
    setDisconnecting(d => ({ ...d, [g.gid]: true }));
    try {
      await disconnectGrant(uid, g.gid);
    } catch (e) {
      showAlert('Could not disconnect', errorText(e), undefined, { icon: 'error' });
    } finally {
      setDisconnecting(d => { const n = { ...d }; delete n[g.gid]; return n; });
    }
  };

  const confirmDisconnect = (g: ConnectorGrant, reason?: string) => {
    showAlert(
      `Disconnect ${g.clientName}?`,
      `${reason ? `${reason} ` : ''}Claude will no longer be able to see or change your lists through this connection. You can connect again from Claude at any time.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Disconnect', style: 'destructive', onPress: () => { runDisconnect(g); } },
      ],
    );
  };

  const untick = (g: ConnectorGrant, scope: ConnectorScope) => {
    const next = scopesWithout(shownScopes(g), scope);
    if (next.length === 0) {
      confirmDisconnect(g, 'This is the last permission, so removing it disconnects the app.');
      return;
    }
    setWanted(w => ({ ...w, [g.gid]: next }));
    queue.request(g.gid, next);
  };

  const confirmDisconnectAll = () => {
    if (!uid || !grants) return;
    const gids = grants.map(g => g.gid);
    showAlert(
      'Disconnect all apps?',
      'Every Claude connection is removed. Claude will no longer be able to see or change your lists until you connect again.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disconnect all',
          style: 'destructive',
          onPress: async () => {
            setDisconnectingAll(true);
            try {
              await disconnectAll(uid, gids);
            } catch (e) {
              showAlert('Could not disconnect', errorText(e), undefined, { icon: 'error' });
            } finally {
              setDisconnectingAll(false);
            }
          },
        },
      ],
    );
  };

  if (!uid) {
    return <View style={styles.center}><Text style={styles.muted}>Sign in to see connected apps.</Text></View>;
  }
  if (grants === null && !loadError) {
    return <View style={styles.center}><ActivityIndicator color={theme.accent.blue} /></View>;
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
      <Text style={styles.intro}>
        Apps you connected from Claude. Each one acts only as you, in your family, and only with the permissions
        ticked here. Unticking takes a permission away straight away; to give one back, connect again from Claude.
      </Text>

      {loadError && (
        <View style={styles.card}><Text style={styles.error}>Could not load your connected apps.</Text></View>
      )}

      {grants !== null && grants.length === 0 && (
        <View style={styles.card} testID="connected-apps-empty">
          <Text style={styles.muted}>No apps connected. Add the shopping list connector in Claude to see it here.</Text>
        </View>
      )}

      {(grants ?? []).map(g => {
        const shown = shownScopes(g);
        const busy = !!disconnecting[g.gid] || disconnectingAll;
        return (
          <View key={g.gid} style={styles.card} testID={`grant-${g.gid}`}>
            <View style={styles.cardHeader}>
              <Icon name="sparkles-outline" size={22} color={theme.accent.blue} />
              <Text style={styles.appName} numberOfLines={1}>{g.clientName}</Text>
            </View>
            <Text style={styles.muted}>Connected {formatWhen(g.createdAt)}</Text>
            <Text style={styles.muted}>Last used {g.lastUsedAt ? formatWhen(g.lastUsedAt) : 'never'}</Text>
            <View style={styles.scopes}>
              {CONNECTOR_SCOPES.map(s => {
                const on = shown.includes(s);
                return (
                  <TouchableOpacity
                    key={s}
                    testID={`scope-${g.gid}-${s}`}
                    style={styles.scopeRow}
                    disabled={!on || busy}
                    onPress={() => untick(g, s)}
                    hitSlop={HIT_SLOP}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on, disabled: !on || busy }}
                  >
                    <Icon
                      name={on ? 'checkbox' : 'square-outline'}
                      size={22}
                      color={on ? theme.accent.blue : theme.text.dim}
                    />
                    <Text style={[styles.scopeText, !on && styles.scopeOff]}>{SCOPE_LABELS[s]}</Text>
                  </TouchableOpacity>
                );
              })}
              {shown.length < CONNECTOR_SCOPES.length && (
                <Text style={styles.hint}>To give a permission back, connect again from Claude.</Text>
              )}
            </View>
            <TouchableOpacity
              style={styles.disconnect}
              disabled={busy}
              onPress={() => confirmDisconnect(g)}
              testID={`disconnect-${g.gid}`}
            >
              {disconnecting[g.gid]
                ? <ActivityIndicator color={theme.accent.red} />
                : <Text style={styles.disconnectText}>Disconnect</Text>}
            </TouchableOpacity>
          </View>
        );
      })}

      {(grants ?? []).length > 1 && (
        <TouchableOpacity
          style={[styles.card, styles.disconnectAll]}
          disabled={disconnectingAll}
          onPress={confirmDisconnectAll}
          testID="disconnect-all"
        >
          {disconnectingAll
            ? <ActivityIndicator color={theme.accent.red} />
            : <Text style={styles.disconnectText}>Disconnect all</Text>}
        </TouchableOpacity>
      )}

      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <Icon name="time-outline" size={22} color={theme.accent.blue} />
          <Text style={styles.appName}>Activity</Text>
        </View>
        {activity.length === 0
          ? <Text style={styles.muted}>Nothing yet.</Text>
          : activity.map(e => (
            <View key={e.id} style={styles.activityRow} testID={`activity-${e.id}`}>
              <Text style={styles.activityText}>{describeActivity(e)}</Text>
              <Text style={styles.activityMeta} numberOfLines={1}>{formatWhen(e.at)} · {e.clientName}</Text>
            </View>
          ))}
      </View>
    </ScrollView>
  );
};

const createStyles = (theme: Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.background.primary },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: theme.background.primary, padding: 24 },
  intro: { color: theme.text.secondary, fontSize: 14, marginHorizontal: 20, marginTop: 16, lineHeight: 20 },
  card: {
    backgroundColor: theme.glass.subtle, marginHorizontal: 15, marginTop: 15, padding: 18, borderRadius: 16,
    borderWidth: 1, borderColor: theme.border.subtle,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  appName: { flex: 1, fontSize: 18, fontWeight: '700', color: theme.text.primary, marginLeft: 10 },
  muted: { color: theme.text.secondary, fontSize: 14, marginTop: 2 },
  error: { color: theme.accent.red, fontSize: 14 },
  scopes: { marginTop: 12 },
  scopeRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8 },
  scopeText: { flex: 1, color: theme.text.primary, fontSize: 15, marginLeft: 10 },
  scopeOff: { color: theme.text.tertiary },
  hint: { color: theme.text.tertiary, fontSize: 13, marginTop: 4 },
  disconnect: {
    marginTop: 14, paddingVertical: 12, borderRadius: 12, alignItems: 'center',
    backgroundColor: theme.accent.redSubtle, borderWidth: 1, borderColor: theme.accent.redDim,
  },
  disconnectAll: { alignItems: 'center', backgroundColor: theme.accent.redSubtle, borderColor: theme.accent.redDim },
  disconnectText: { color: theme.accent.red, fontSize: 16, fontWeight: '600' },
  activityRow: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: theme.border.subtle },
  activityText: { color: theme.text.primary, fontSize: 15 },
  activityMeta: { color: theme.text.tertiary, fontSize: 12, marginTop: 2 },
});

export default ConnectedAppsScreen;
