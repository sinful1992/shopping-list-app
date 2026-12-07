/**
 * Task 240: Settings' family members list updates while it is open, and its
 * listener stops when Settings closes, also when it closes during the group read.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { useSettings } from '../useSettings';
import AuthenticationModule from '../../services/AuthenticationModule';

const mockUser = { uid: 'c', email: 'c@example.com', displayName: 'C', familyGroupId: 'g' };
const mockSubs: Array<{ cb: (m: any[]) => void; stopped: boolean }> = [];
jest.mock('../../contexts/UserContext', () => ({ useUser: () => mockUser }));
jest.mock('../../services/AuthenticationModule', () => ({
  __esModule: true,
  default: {
    getUserFamilyGroup: jest.fn(async () => ({ id: 'g', name: 'F', createdBy: 'c', invitationCode: 'ABCD2345', memberIds: { c: true } })),
    listenForJoinRequests: jest.fn(() => () => {}),
  },
}));
jest.mock('../../services/SyncEngine', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/NotificationManager', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn() } }));
jest.mock('../../services/FamilyMembers', () => ({
  // The old hook's one-time read: answers with the first list only.
  loadFamilyMembers: jest.fn(async () => [{ uid: 'c' }]),
  subscribeFamilyMembers: jest.fn((_g: string, cb: (m: any[]) => void) => {
    const s = { cb, stopped: false };
    mockSubs.push(s);
    cb([{ uid: 'c' }]);
    return () => { s.stopped = true; };
  }),
}));
jest.mock('../../services/ReceiptOCRService', () => ({
  __esModule: true,
  default: { getStoredServerUrl: jest.fn(async () => null), setServerUrl: jest.fn() },
}));
jest.mock('@react-native-firebase/database', () => ({ getDatabase: jest.fn(), ref: jest.fn(), update: jest.fn(), updateProfile: jest.fn() }));

async function mount() {
  const result = { current: null as unknown as ReturnType<typeof useSettings> };
  const Harness = () => { result.current = useSettings(); return null; };
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<Harness />); });
  return { result, r };
}
const live = () => mockSubs.filter(s => !s.stopped);

beforeEach(() => { mockSubs.length = 0; jest.clearAllMocks(); });

it('a member who joins while Settings is open shows without leaving', async () => {
  const { result } = await mount();
  expect(result.current.familyMembers.map(m => m.uid)).toEqual(['c']);
  await act(async () => { live().forEach(s => s.cb([{ uid: 'c' }, { uid: 'new' }])); });
  expect(result.current.familyMembers.map(m => m.uid)).toEqual(['c', 'new']);
});

it('one live listener; it stops when Settings closes', async () => {
  const { r } = await mount();
  expect(live()).toHaveLength(1);
  await act(async () => { r.unmount(); });
  expect(live()).toHaveLength(0);
});

it('refresh replaces the listener instead of adding a second one', async () => {
  const { result } = await mount();
  await act(async () => { await result.current.refresh(); });
  expect(mockSubs).toHaveLength(2);
  expect(live()).toHaveLength(1);
});

it('closing Settings during the group read leaves no listener running', async () => {
  let release!: () => void;
  (AuthenticationModule.getUserFamilyGroup as jest.Mock).mockImplementationOnce(
    () => new Promise(res => { release = () => res({ id: 'g', memberIds: { c: true }, invitationCode: 'X' }); }),
  );
  let r!: ReactTestRenderer;
  const Harness = () => { useSettings(); return null; };
  await act(async () => { r = create(<Harness />); });
  await act(async () => { r.unmount(); });
  await act(async () => { release(); });
  expect(live()).toHaveLength(0);
});

it('a failed group read still keeps the members list live', async () => {
  (AuthenticationModule.getUserFamilyGroup as jest.Mock).mockRejectedValueOnce(new Error('offline'));
  const { result } = await mount();
  await act(async () => { live().forEach(s => s.cb([{ uid: 'c' }, { uid: 'd' }])); });
  expect(result.current.familyMembers.map(m => m.uid)).toEqual(['c', 'd']);
});
