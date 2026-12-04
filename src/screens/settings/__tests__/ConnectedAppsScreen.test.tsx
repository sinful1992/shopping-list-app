/**
 * Task 220: Settings → Connected apps. Rendering from live grants/activity, untick-only permissions (quick unticks
 * all kept, last one = Disconnect with confirm), Disconnect, Disconnect all, and error paths.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { ActivityIndicator, Text, TouchableOpacity } from 'react-native';

type Btn = { text: string; style?: string; onPress?: () => unknown };
const mockAlerts: Array<{ title: string; message?: string; buttons?: Btn[] }> = [];
let mockUser: { uid: string } | null = { uid: 'u1' };
let mockGrantsCb: ((g: unknown) => void) | null = null;
let mockGrantsErr: ((e: Error) => void) | null = null;
let mockActivityCb: ((a: unknown) => void) | null = null;
let mockActivityErr: ((e: Error) => void) | null = null;
const mockOffGrants = jest.fn();
const mockOffActivity = jest.fn();

jest.mock('../../../contexts/AlertContext', () => ({
  useAlert: () => ({ showAlert: (title: string, message?: string, buttons?: Btn[]) => mockAlerts.push({ title, message, buttons }) }),
}));
jest.mock('../../../contexts/ThemeContext', () => {
  const { DARK_THEME: theme } = jest.requireActual('../../../styles/theme');
  return { useTheme: () => ({ theme }) };
});
jest.mock('../../../hooks/useBottomInset', () => ({ useBottomInset: () => 20 }));
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('@react-native-firebase/auth', () => ({ getAuth: () => ({ currentUser: mockUser }) }));
jest.mock('../../../services/ConnectorGrants', () => {
  const actual = jest.requireActual('../../../services/ConnectorGrants');
  return {
    ...actual,
    subscribeGrants: jest.fn((_uid: string, cb: (g: unknown) => void, err: (e: Error) => void) => {
      mockGrantsCb = cb; mockGrantsErr = err; return mockOffGrants;
    }),
    subscribeActivity: jest.fn((_uid: string, cb: (a: unknown) => void, err: (e: Error) => void) => {
      mockActivityCb = cb; mockActivityErr = err; return mockOffActivity;
    }),
    setGrantScopes: jest.fn(() => Promise.resolve([])),
    disconnectGrant: jest.fn(() => Promise.resolve('server')),
    disconnectAll: jest.fn(() => Promise.resolve()),
  };
});

import ConnectedAppsScreen from '../ConnectedAppsScreen';
import * as svc from '../../../services/ConnectorGrants';
import type { ConnectorGrant, ActivityEntry } from '../../../services/ConnectorGrants';

const setGrantScopes = svc.setGrantScopes as jest.Mock;
const disconnectGrant = svc.disconnectGrant as jest.Mock;
const disconnectAll = svc.disconnectAll as jest.Mock;

const grant = (over: Partial<ConnectorGrant> = {}): ConnectorGrant => ({
  gid: 'g1', clientName: 'Claude', scopes: ['lists:read', 'lists:write'], createdAt: 1, lastUsedAt: null, ...over,
});

async function render(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<ConnectedAppsScreen />); });
  return r;
}
const push = async (cb: ((v: unknown) => void) | null, v: unknown) => { await act(async () => { cb!(v); }); };
const byId = (r: ReactTestRenderer, id: string) => r.root.find(n => n.props.testID === id && n.type === TouchableOpacity);
const hasId = (r: ReactTestRenderer, id: string) => r.root.findAll(n => n.props.testID === id).length > 0;
const press = async (r: ReactTestRenderer, id: string) => { await act(async () => { await byId(r, id).props.onPress(); }); };
const texts = (r: ReactTestRenderer) => r.root.findAllByType(Text).map(t => [].concat(t.props.children).join(''));
const lastAlert = () => mockAlerts[mockAlerts.length - 1];
const tapAlert = async (label: string) => {
  const b = lastAlert().buttons!.find(x => x.text === label)!;
  expect(b).toBeDefined();
  await act(async () => { await b.onPress?.(); });
};
const checked = (r: ReactTestRenderer, gid: string, s: string) =>
  byId(r, `scope-${gid}-${s}`).props.accessibilityState.checked;

beforeEach(() => {
  mockAlerts.length = 0;
  mockUser = { uid: 'u1' };
  mockGrantsCb = mockGrantsErr = mockActivityCb = mockActivityErr = null;
  jest.clearAllMocks();
  setGrantScopes.mockImplementation(() => Promise.resolve([]));
  disconnectGrant.mockImplementation(() => Promise.resolve('server'));
  disconnectAll.mockImplementation(() => Promise.resolve());
});

describe('ConnectedAppsScreen', () => {
  it('asks to sign in when there is no user, and subscribes to nothing', async () => {
    mockUser = null;
    const r = await render();
    expect(texts(r)).toContain('Sign in to see connected apps.');
    expect(svc.subscribeGrants).not.toHaveBeenCalled();
  });

  it('shows a spinner until grants arrive, then the empty state', async () => {
    const r = await render();
    expect(r.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    expect(svc.subscribeGrants).toHaveBeenCalledWith('u1', expect.any(Function), expect.any(Function));
    await push(mockGrantsCb, []);
    expect(hasId(r, 'connected-apps-empty')).toBe(true);
    expect(hasId(r, 'disconnect-all')).toBe(false);
  });

  it('shows an error when grants cannot be read, and recovers on the next snapshot', async () => {
    const r = await render();
    await act(async () => { mockGrantsErr!(new Error('permission_denied')); });
    expect(texts(r)).toContain('Could not load your connected apps.');
    await push(mockGrantsCb, [grant()]);
    expect(texts(r)).not.toContain('Could not load your connected apps.');
  });

  it('unsubscribes both listeners on unmount', async () => {
    const r = await render();
    await act(async () => { r.unmount(); });
    expect(mockOffGrants).toHaveBeenCalled();
    expect(mockOffActivity).toHaveBeenCalled();
  });

  it('renders a grant: name, dates, ticked and unticked permissions, give-back hint', async () => {
    const r = await render();
    await push(mockGrantsCb, [grant({ createdAt: new Date(2026, 11, 3, 9, 5).getTime() })]);
    const t = texts(r);
    expect(t).toContain('Claude');
    expect(t).toContain('Connected 3 Dec 2026, 09:05');
    expect(t).toContain('Last used never');
    expect(checked(r, 'g1', 'lists:read')).toBe(true);
    expect(checked(r, 'g1', 'lists:write')).toBe(true);
    expect(checked(r, 'g1', 'lists:delete')).toBe(false);
    expect(byId(r, 'scope-g1-lists:delete').props.disabled).toBe(true);
    expect(t).toContain('To give a permission back, connect again from Claude.');
  });

  it('unticking sends the remaining scopes and shows the box unticked at once', async () => {
    const r = await render();
    await push(mockGrantsCb, [grant()]);
    await press(r, 'scope-g1-lists:write');
    expect(setGrantScopes).toHaveBeenCalledWith('g1', ['lists:read']);
    expect(checked(r, 'g1', 'lists:write')).toBe(false);
    expect(mockAlerts).toHaveLength(0);
  });

  it('keeps two quick unticks on different boxes (second is sent after the first, not dropped)', async () => {
    let release!: () => void;
    setGrantScopes.mockImplementationOnce(() => new Promise(res => { release = () => res(['lists:read', 'lists:delete']); }));
    const r = await render();
    await push(mockGrantsCb, [grant({ scopes: ['lists:read', 'lists:write', 'lists:delete'] })]);
    await press(r, 'scope-g1-lists:write');
    await press(r, 'scope-g1-lists:delete');
    expect(checked(r, 'g1', 'lists:delete')).toBe(false);
    await act(async () => { release(); });
    expect(setGrantScopes.mock.calls).toEqual([['g1', ['lists:read', 'lists:delete']], ['g1', ['lists:read']]]);
  });

  it('unticking the last box asks to disconnect instead, and Cancel changes nothing', async () => {
    const r = await render();
    await push(mockGrantsCb, [grant({ scopes: ['lists:read'] })]);
    await press(r, 'scope-g1-lists:read');
    expect(setGrantScopes).not.toHaveBeenCalled();
    expect(lastAlert().title).toBe('Disconnect Claude?');
    expect(lastAlert().message).toMatch(/last permission/);
    await tapAlert('Cancel');
    expect(disconnectGrant).not.toHaveBeenCalled();
    await press(r, 'scope-g1-lists:read');
    await tapAlert('Disconnect');
    expect(disconnectGrant).toHaveBeenCalledWith('u1', 'g1');
  });

  it('a refused untick shows the error and the box comes back ticked', async () => {
    setGrantScopes.mockImplementationOnce(() => Promise.reject(new svc.GrantScopesError('network', 'Could not reach the server.')));
    const r = await render();
    await push(mockGrantsCb, [grant()]);
    await press(r, 'scope-g1-lists:write');
    expect(lastAlert()).toMatchObject({ title: 'Could not change permissions', message: 'Could not reach the server.' });
    expect(checked(r, 'g1', 'lists:write')).toBe(true);
  });

  it('a non-service error shows a generic message', async () => {
    setGrantScopes.mockImplementationOnce(() => Promise.reject(new Error('internal detail')));
    const r = await render();
    await push(mockGrantsCb, [grant()]);
    await press(r, 'scope-g1-lists:write');
    expect(lastAlert().message).toBe('Something went wrong. Try again.');
  });

  it('a permission removed elsewhere shows unticked even with a pending untick', async () => {
    let release!: () => void;
    setGrantScopes.mockImplementationOnce(() => new Promise(res => { release = () => res([]); }));
    const r = await render();
    await push(mockGrantsCb, [grant({ scopes: ['lists:read', 'lists:write', 'lists:delete'] })]);
    await press(r, 'scope-g1-lists:delete');
    await push(mockGrantsCb, [grant({ scopes: ['lists:write', 'lists:delete'] })]);
    expect(checked(r, 'g1', 'lists:read')).toBe(false);
    expect(checked(r, 'g1', 'lists:write')).toBe(true);
    expect(checked(r, 'g1', 'lists:delete')).toBe(false);
    await act(async () => { release(); });
  });

  it('Disconnect confirms, then disconnects; buttons are disabled while it runs', async () => {
    let release!: () => void;
    disconnectGrant.mockImplementationOnce(() => new Promise(res => { release = () => res('server'); }));
    const r = await render();
    await push(mockGrantsCb, [grant()]);
    await press(r, 'disconnect-g1');
    expect(lastAlert().title).toBe('Disconnect Claude?');
    await act(async () => { lastAlert().buttons!.find(b => b.text === 'Disconnect')!.onPress!(); });
    expect(disconnectGrant).toHaveBeenCalledWith('u1', 'g1');
    expect(byId(r, 'disconnect-g1').props.disabled).toBe(true);
    expect(byId(r, 'scope-g1-lists:read').props.disabled).toBe(true);
    await act(async () => { release(); });
    expect(byId(r, 'disconnect-g1').props.disabled).toBe(false);
  });

  it('a failed Disconnect shows the error', async () => {
    disconnectGrant.mockImplementationOnce(() => Promise.reject(new Error('permission_denied')));
    const r = await render();
    await push(mockGrantsCb, [grant()]);
    await press(r, 'disconnect-g1');
    await tapAlert('Disconnect');
    expect(lastAlert().title).toBe('Could not disconnect');
  });

  it('Disconnect all shows only with 2+ grants, confirms, and passes every gid', async () => {
    const r = await render();
    await push(mockGrantsCb, [grant(), grant({ gid: 'g2', clientName: 'Claude Code' })]);
    await press(r, 'disconnect-all');
    expect(lastAlert().title).toBe('Disconnect all apps?');
    await tapAlert('Cancel');
    expect(disconnectAll).not.toHaveBeenCalled();
    await press(r, 'disconnect-all');
    await tapAlert('Disconnect all');
    expect(disconnectAll).toHaveBeenCalledWith('u1', ['g1', 'g2']);
    expect(byId(r, 'disconnect-all').props.disabled).toBe(false);
  });

  it('a failed Disconnect all shows the error', async () => {
    disconnectAll.mockImplementationOnce(() => Promise.reject(new Error('x')));
    const r = await render();
    await push(mockGrantsCb, [grant(), grant({ gid: 'g2' })]);
    await press(r, 'disconnect-all');
    await tapAlert('Disconnect all');
    expect(lastAlert().title).toBe('Could not disconnect');
  });

  it('lists activity with its description, time and app; empty shows Nothing yet; errors clear it', async () => {
    const r = await render();
    await push(mockGrantsCb, []);
    expect(texts(r)).toContain('Nothing yet.');
    const entry: ActivityEntry = {
      id: '-a', at: new Date(2026, 11, 3, 14, 0).getTime(), gid: 'g1', clientName: 'Claude', tool: 'add_items',
      listName: 'Tesco', count: 2, result: 'ok',
    };
    await push(mockActivityCb, [entry]);
    expect(texts(r)).toContain('Added 2 items to "Tesco"');
    expect(texts(r)).toContain('3 Dec 2026, 14:00 · Claude');
    await act(async () => { mockActivityErr!(new Error('denied')); });
    expect(texts(r)).toContain('Nothing yet.');
  });
});
