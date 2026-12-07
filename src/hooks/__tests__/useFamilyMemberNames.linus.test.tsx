/**
 * Task 240: Home's member names (who added a list) update live.
 */
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { useFamilyMemberNames } from '../useFamilyMemberNames';

const mockSubs: Array<{ g: string; cb: (m: any[]) => void; stopped: boolean }> = [];
jest.mock('../../services/AuthenticationModule', () => ({
  __esModule: true,
  default: { getUserFamilyGroup: jest.fn(async () => ({ id: 'g', memberIds: { a: true } })) },
}));
jest.mock('../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn() } }));
jest.mock('../../services/FamilyMembers', () => ({
  memberName: (m: any) => m.displayName || '',
  loadFamilyMembers: jest.fn(async () => [{ uid: 'a', displayName: 'Ann' }]),
  subscribeFamilyMembers: jest.fn((g: string, cb: (m: any[]) => void) => {
    const s = { g, cb, stopped: false };
    mockSubs.push(s);
    cb([{ uid: 'a', displayName: 'Ann' }]);
    return () => { s.stopped = true; };
  }),
}));

let names: Map<string, string>;
const Harness = ({ g, uid }: { g: string | null; uid: string | null }) => { names = useFamilyMemberNames(g, uid); return null; };
const live = () => mockSubs.filter(s => !s.stopped);

beforeEach(() => { mockSubs.length = 0; });

it('a rename shows without leaving the screen', async () => {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<Harness g="g" uid="a" />); });
  expect(names.get('a')).toBe('Ann');
  await act(async () => { live().forEach(s => s.cb([{ uid: 'a', displayName: 'Annie' }, { uid: 'b', displayName: 'Bob' }])); });
  expect(names.get('a')).toBe('Annie');
  expect(names.get('b')).toBe('Bob');
  await act(async () => { r.unmount(); });
});

it('stops on unmount, and moves to the new group when it changes', async () => {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<Harness g="g" uid="a" />); });
  await act(async () => { r.update(<Harness g="h" uid="a" />); });
  expect(live().map(s => s.g)).toEqual(['h']);
  await act(async () => { r.unmount(); });
  expect(live()).toHaveLength(0);
});

it('no group or no user: empty and no listener', async () => {
  await act(async () => { create(<Harness g={null} uid="a" />); });
  expect(names.size).toBe(0);
  expect(mockSubs).toHaveLength(0);
});
