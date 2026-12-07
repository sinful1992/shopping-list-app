/**
 * The creator removes a member; the row disappears at once and a refusal leaves it in place.
 */
import React from 'react';
import { act, create } from 'react-test-renderer';
import { useSettings } from '../useSettings';
import AuthenticationModule from '../../services/AuthenticationModule';

const mockUser = { uid: 'c', email: 'c@example.com', displayName: 'C', familyGroupId: 'g' };
jest.mock('../../contexts/UserContext', () => ({ useUser: () => mockUser }));
jest.mock('../../services/AuthenticationModule', () => ({
  __esModule: true,
  default: {
    getUserFamilyGroup: jest.fn(async () => ({ id: 'g', name: 'F', createdBy: 'c', invitationCode: 'ABCD2345', memberIds: { c: true, bob: true } })),
    listenForJoinRequests: jest.fn(() => () => {}),
    removeMember: jest.fn(async () => undefined),
  },
}));
jest.mock('../../services/SyncEngine', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/NotificationManager', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn() } }));
jest.mock('../../services/FamilyMembers', () => ({
  loadFamilyMembers: jest.fn(async () => [{ uid: 'c', email: 'c@example.com' }, { uid: 'bob', email: 'bob@example.com' }]),
  subscribeFamilyMembers: jest.fn((_g: string, cb: (m: unknown[]) => void) => { cb([{ uid: 'c', email: 'c@example.com' }, { uid: 'bob', email: 'bob@example.com' }]); return () => {}; }),
}));
jest.mock('../../services/ReceiptOCRService', () => ({
  __esModule: true,
  default: { getStoredServerUrl: jest.fn(async () => null), setServerUrl: jest.fn() },
}));
jest.mock('@react-native-firebase/database', () => ({ getDatabase: jest.fn(), ref: jest.fn(), update: jest.fn(), updateProfile: jest.fn() }));

const removeMember = AuthenticationModule.removeMember as jest.Mock;

async function hook() {
  const result = { current: null as unknown as ReturnType<typeof useSettings> };
  const Harness = () => { result.current = useSettings(); return null; };
  await act(async () => { create(<Harness />); });
  return result;
}

beforeEach(() => jest.clearAllMocks());

describe('useSettings.removeMember', () => {
  it('removes in the family\'s group and drops the row', async () => {
    const r = await hook();
    expect(r.current.familyMembers.map(m => m.uid)).toEqual(['c', 'bob']);
    await act(async () => { await r.current.removeMember('bob'); });
    expect(removeMember).toHaveBeenCalledWith('g', 'bob');
    expect(r.current.familyMembers.map(m => m.uid)).toEqual(['c']);
  });

  it('a refusal throws and keeps the row', async () => {
    removeMember.mockRejectedValueOnce(new Error('permission_denied'));
    const r = await hook();
    await act(async () => { await expect(r.current.removeMember('bob')).rejects.toThrow('permission_denied'); });
    expect(r.current.familyMembers.map(m => m.uid)).toEqual(['c', 'bob']);
  });
});
