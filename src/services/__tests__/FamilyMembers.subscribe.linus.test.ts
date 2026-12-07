/**
 * Task 240: the members list (Settings, Home names) was read once, so a member
 * who joined, left or renamed showed only after the screen was opened again.
 * subscribeFamilyMembers keeps it live.
 */
type Cb = (snap: { val: () => any }) => void;
type ErrCb = (e: Error) => void;
const mockListeners = new Map<string, { cb: Cb; err?: ErrCb; stopped: boolean }[]>();

jest.mock('@react-native-firebase/database', () => ({
  getDatabase: jest.fn(() => ({})),
  ref: jest.fn((_db: unknown, path: string) => ({ path })),
  get: jest.fn(),
  onValue: jest.fn((r: { path: string }, cb: Cb, err?: ErrCb) => {
    const entry = { cb, err, stopped: false };
    const list = mockListeners.get(r.path) ?? [];
    list.push(entry);
    mockListeners.set(r.path, list);
    return () => { entry.stopped = true; };
  }),
}));
jest.mock('../CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn() } }));

import { subscribeFamilyMembers } from '../FamilyMembers';
import CrashReporting from '../CrashReporting';

const live = (path: string) => (mockListeners.get(path) ?? []).filter(l => !l.stopped);
const fire = (path: string, v: any) => live(path).forEach(l => l.cb({ val: () => v }));
const fail = (path: string, e = new Error('permission_denied')) => live(path).forEach(l => l.err?.(e));
const IDS = 'familyGroups/g/memberIds';
const uids = (calls: any[][]) => calls[calls.length - 1][0].map((m: any) => m.uid);

beforeEach(() => { mockListeners.clear(); jest.clearAllMocks(); });

it('reports all members once every profile has answered, in memberIds order', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true, b: true });
  fire('/users/b', { displayName: 'Bob' });
  expect(on).not.toHaveBeenCalled(); // a still loading: no half list
  fire('/users/a', { displayName: 'Ann', uid: 'a' });
  expect(on).toHaveBeenCalledTimes(1);
  expect(on.mock.calls[0][0]).toEqual([{ displayName: 'Ann', uid: 'a' }, { displayName: 'Bob', uid: 'b' }]);
});

it('a member who joins shows without re-subscribing', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true });
  fire('/users/a', { displayName: 'Ann' });
  fire(IDS, { a: true, c: true });
  fire('/users/c', { displayName: 'Cat' });
  expect(uids(on.mock.calls)).toEqual(['a', 'c']);
  expect(live('/users/a')).toHaveLength(1); // a's profile listener is kept, not reopened
});

it('a member who leaves goes, and their profile listener stops', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true, b: true });
  fire('/users/a', { displayName: 'Ann' });
  fire('/users/b', { displayName: 'Bob' });
  fire(IDS, { a: true });
  expect(uids(on.mock.calls)).toEqual(['a']);
  expect(live('/users/b')).toHaveLength(0);
});

it('a rename shows', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true });
  fire('/users/a', { displayName: 'Ann' });
  fire('/users/a', { displayName: 'Annie' });
  expect(on.mock.calls[1][0][0].displayName).toBe('Annie');
});

it('an unreadable or missing profile costs its own row only', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true, b: true, c: true });
  fire('/users/a', { displayName: 'Ann' });
  fail('/users/b');
  fire('/users/c', null);
  expect(uids(on.mock.calls)).toEqual(['a']);
  expect(CrashReporting.recordError).toHaveBeenCalledWith(expect.any(Error), 'subscribeFamilyMembers profile');
});

it('an empty or removed group reports an empty list', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, null);
  expect(on).toHaveBeenCalledWith([]);
});

it('a refused memberIds read (removed from the group) goes to onError', () => {
  const on = jest.fn();
  const onError = jest.fn();
  subscribeFamilyMembers('g', on, onError);
  fail(IDS);
  expect(onError).toHaveBeenCalledWith(expect.any(Error));
  expect(on).not.toHaveBeenCalled();
});

it('after unsubscribe every listener stops and nothing more is reported', () => {
  const on = jest.fn();
  const stop = subscribeFamilyMembers('g', on);
  fire(IDS, { a: true, b: true });
  fire('/users/a', { displayName: 'Ann' });
  const lateB = live('/users/b')[0];
  stop();
  lateB.cb({ val: () => ({ displayName: 'Bob' }) }); // a late answer after stop
  expect(on).not.toHaveBeenCalled();
  expect(live(IDS)).toHaveLength(0);
  expect(live('/users/a')).toHaveLength(0);
  expect(live('/users/b')).toHaveLength(0);
  stop(); // twice is harmless
});

it('a late answer from a removed member\'s listener is ignored', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true, b: true });
  fire('/users/a', { displayName: 'Ann' });
  const oldB = live('/users/b')[0];
  fire(IDS, { a: true });
  oldB.cb({ val: () => ({ displayName: 'Bob' }) });
  expect(uids(on.mock.calls)).toEqual(['a']);
});

it('a member removed and re-added gets a fresh profile listener', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  fire(IDS, { a: true });
  fire('/users/a', { displayName: 'Ann' });
  fire(IDS, {});
  fire(IDS, { a: true });
  expect(live('/users/a')).toHaveLength(1);
  fire('/users/a', { displayName: 'Ann' });
  expect(uids(on.mock.calls)).toEqual(['a']);
});

it('a large family (200 members) is reported once all answer', () => {
  const on = jest.fn();
  subscribeFamilyMembers('g', on);
  const ids = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`u${i}`, true]));
  fire(IDS, ids);
  for (let i = 0; i < 200; i++) fire(`/users/u${i}`, { displayName: `N${i}` });
  expect(on.mock.calls[on.mock.calls.length - 1][0]).toHaveLength(200);
});
