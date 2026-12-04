/**
 * Who sees "Remove from family" on a member row (task 222, A10): only the family's creator, and never on their
 * own row. The database rules enforce the same, so this only decides what the screen offers.
 */
export function canRemoveMember(viewerUid: string | null | undefined, creatorUid: string | null | undefined, memberUid: string): boolean {
  return !!viewerUid && !!creatorUid && viewerUid === creatorUid && memberUid !== viewerUid;
}
