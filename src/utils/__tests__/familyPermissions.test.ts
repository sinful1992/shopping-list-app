import { canRemoveMember } from '../familyPermissions';

describe('canRemoveMember (task 222, A10)', () => {
  it('the creator sees it on other members', () => {
    expect(canRemoveMember('c', 'c', 'bob')).toBe(true);
  });
  it('never on the creator\'s own row', () => {
    expect(canRemoveMember('c', 'c', 'c')).toBe(false);
  });
  it('an ordinary member never sees it', () => {
    expect(canRemoveMember('bob', 'c', 'eve')).toBe(false);
    expect(canRemoveMember('bob', 'c', 'c')).toBe(false);
  });
  it('nothing while the user or the creator is unknown', () => {
    expect(canRemoveMember(null, 'c', 'bob')).toBe(false);
    expect(canRemoveMember('c', undefined, 'bob')).toBe(false);
    expect(canRemoveMember('', '', 'bob')).toBe(false);
  });
});
