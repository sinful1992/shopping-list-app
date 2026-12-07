import { getDatabase, ref, get, onValue } from '@react-native-firebase/database';
import { User, Unsubscribe } from '../models/types';
import CrashReporting from './CrashReporting';

export async function loadFamilyMembers(memberIds: string[]): Promise<User[]> {
  if (memberIds.length === 0) return [];

  const db = getDatabase();
  // allSettled, not all: a single unreadable member must cost one row, not
  // the whole list. A member admitted into memberIds whose own profile has
  // not caught up yet is exactly such a read.
  const results = await Promise.allSettled(
    memberIds.map(id => get(ref(db, `/users/${id}`)))
  );

  const members: User[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const member = result.value.val();
      // Older profiles may lack uid; the path id is the member's uid.
      if (member) members.push({ ...member, uid: member.uid ?? memberIds[i] });
    } else {
      CrashReporting.recordError(
        result.reason as Error,
        'loadFamilyMembers',
      );
    }
  });
  return members;
}

export function memberName(member: User): string {
  return member.displayName || member.role || member.email?.split('@')[0] || '';
}

/**
 * The family's members, live (task 240). Settings and Home read them once, so
 * a member who joined, left or renamed showed only after the screen was left
 * and opened again. This listens to the group's memberIds and to each
 * member's profile, and calls onMembers with the whole list (in memberIds
 * order) once every current member's profile has answered, then on each change.
 * A profile that cannot be read costs its own row only, as in loadFamilyMembers.
 * After the returned unsubscribe, onMembers is never called again.
 */
export function subscribeFamilyMembers(
  familyGroupId: string,
  onMembers: (members: User[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  const db = getDatabase();
  let stopped = false;
  let order: string[] = [];
  // undefined: not answered yet; null: no profile or unreadable
  const profiles = new Map<string, User | null | undefined>();
  const profileUnsubs = new Map<string, () => void>();

  const emit = () => {
    if (stopped) return;
    if (order.some(id => profiles.get(id) === undefined)) return;
    onMembers(order.map(id => profiles.get(id)).filter((m): m is User => !!m));
  };

  const unsubIds = onValue(
    ref(db, `familyGroups/${familyGroupId}/memberIds`),
    snapshot => {
      if (stopped) return;
      const val = snapshot.val();
      const ids = val && typeof val === 'object' ? Object.keys(val) : [];
      const keep = new Set(ids);
      for (const [id, unsub] of [...profileUnsubs]) {
        if (keep.has(id)) continue;
        unsub();
        profileUnsubs.delete(id);
        profiles.delete(id);
      }
      order = ids;
      for (const id of ids) {
        if (profileUnsubs.has(id)) continue;
        profiles.set(id, undefined);
        profileUnsubs.set(id, onValue(
          ref(db, `/users/${id}`),
          profileSnap => {
            if (stopped || !profileUnsubs.has(id)) return;
            const member = profileSnap.val();
            // Older profiles may lack uid; the path id is the member's uid.
            profiles.set(id, member ? { ...member, uid: member.uid ?? id } : null);
            emit();
          },
          error => {
            if (stopped || !profileUnsubs.has(id)) return;
            profiles.set(id, null);
            CrashReporting.recordError(error as Error, 'subscribeFamilyMembers profile');
            emit();
          },
        ));
      }
      emit();
    },
    error => {
      if (stopped) return;
      CrashReporting.recordError(error as Error, 'subscribeFamilyMembers');
      onError?.(error as Error);
    },
  );

  return () => {
    if (stopped) return;
    stopped = true;
    unsubIds();
    profileUnsubs.forEach(unsub => unsub());
    profileUnsubs.clear();
    profiles.clear();
  };
}
