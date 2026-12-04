// Task 222 A5/A6: the webhook's input guards. Each bad string below was usable on the old code, which put the
// client-chosen RevenueCat app_user_id straight into an admin-token database URL.
import { bearerMatches, isEventTime, isSafeKey, isSafeUid } from './guards'

describe('isSafeUid (A5: app_user_id is client-chosen via Purchases.logIn)', () => {
  it.each(['Xy7aB3kLm9QpRsTuVwZ0aBcDeF12', 'google:123', 'a', 'u-1_2@x'])('accepts %s', v => expect(isSafeUid(v)).toBe(true))
  it.each([
    'attacker/fake', '../familyGroups/victim', 'a/../b', 'uid?x=1', 'uid#frag', 'uid.json', '$RCAnonymousID:abc',
    'a[0]', 'a b', 'a\u0000b', 'é', '', 'x'.repeat(129), null, undefined, 42, {}, ['a'],
  ])('refuses %j', v => expect(isSafeUid(v)).toBe(false))
})

describe('isSafeKey (A5: the stored familyGroupId)', () => {
  it.each(['-NxYz123AbC', 'group_1'])('accepts %s', v => expect(isSafeKey(v)).toBe(true))
  it.each(['g/../../users', 'g.json', 'g:1', 'g@x', '', 'x'.repeat(129), true, { a: 1 }])('refuses %j', v => expect(isSafeKey(v)).toBe(false))
})

describe('isEventTime (A5: no ratchet bypass with a missing time)', () => {
  it('accepts a ms timestamp', () => expect(isEventTime(1_764_000_000_000)).toBe(true))
  it.each([undefined, null, '1764000000000', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2])('refuses %j', v => expect(isEventTime(v)).toBe(false))
})

describe('bearerMatches (A6)', () => {
  const S = 's3cret-value'
  it('accepts the exact header', () => expect(bearerMatches(`Bearer ${S}`, S)).toBe(true))
  it.each([
    null, '', 'Bearer', `Bearer ${S}x`, `Bearer ${S.slice(0, -1)}`, `bearer ${S}`, ` Bearer ${S}`, S, `Bearer ${S.toUpperCase()}`,
  ])('refuses %j', h => expect(bearerMatches(h as string | null, S)).toBe(false))
  it('an empty secret never matches, not even an empty Bearer', () => {
    expect(bearerMatches('Bearer ', '')).toBe(false)
    expect(bearerMatches('', '')).toBe(false)
  })
})
