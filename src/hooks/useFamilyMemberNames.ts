import { useEffect, useState } from 'react';
import { subscribeFamilyMembers, memberName } from '../services/FamilyMembers';

/**
 * uid → name for the family group's current members, live (task 240): a
 * member who joins, leaves or renames updates without leaving the screen.
 * Empty until loaded, or when offline.
 */
export function useFamilyMemberNames(familyGroupId: string | null, currentUid: string | null): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map());

  useEffect(() => {
    if (!familyGroupId || !currentUid) {
      setNames(new Map());
      return;
    }
    return subscribeFamilyMembers(familyGroupId, members => {
      setNames(new Map(members.map(m => [m.uid, memberName(m)])));
    });
  }, [familyGroupId, currentUid]);

  return names;
}
