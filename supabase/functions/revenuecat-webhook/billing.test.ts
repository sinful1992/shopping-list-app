// Task 222 A9: one subscription pays for one family. On the old code (tier set on the payer's current family
// only, nothing recorded) the "moves on" and "expiry after moving" cases below left family A premium for ever.
import { readFileSync } from 'fs'
import { join } from 'path'
import { activeTier, bindSubscription, endSubscription, releaseGroup, MAX_MEMBERS_CHECKED, ENTITLEMENT_ID } from './billing'
import type { BillingDb } from './billing'

type Tree = Record<string, any>

function fakeDb(tree: Tree) {
  const tiers: Array<[string, string, number]> = []
  const parts = (p: string) => p.split('/').filter(Boolean)
  const db: BillingDb = {
    async get(p) {
      let n: any = tree
      for (const k of parts(p)) n = n?.[k]
      return n ?? null
    },
    async patch(p, v) {
      let n: any = tree
      for (const k of parts(p)) n = (n[k] ??= {})
      Object.assign(n, v)
    },
    async setTier(g, t, at) {
      const fam = (tree.familyGroups ??= {})[g] ??= {}
      if (typeof fam.tierUpdatedAt === 'number' && at <= fam.tierUpdatedAt) return false
      fam.subscriptionTier = t
      fam.tierUpdatedAt = at
      tiers.push([g, t, at])
      return true
    },
  }
  return { db, tree, tiers }
}

const fam = (members: string[], tier = 'free', at = 0) =>
  ({ memberIds: Object.fromEntries(members.map(m => [m, true])), subscriptionTier: tier, tierUpdatedAt: at })

describe('bindSubscription', () => {
  it('first purchase: the family goes premium and the binding is recorded', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer']) } })
    expect(await bindSubscription(s.db, 'payer', 'gA', 'premium', 100)).toBe(true)
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('premium')
    expect(s.tree.billing.payer).toEqual({ groupId: 'gA', tier: 'premium', at: 100 })
  })

  it('the payer moves on to family B: B goes premium, A drops to free (old code: A stayed premium)', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['other'], 'premium', 100), gB: fam(['payer']) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    await bindSubscription(s.db, 'payer', 'gB', 'premium', 200)
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
    expect(s.tree.familyGroups.gB.subscriptionTier).toBe('premium')
    expect(s.tree.billing.payer.groupId).toBe('gB')
  })

  it('family A keeps premium when another member of it still pays for it', async () => {
    const s = fakeDb({
      familyGroups: { gA: fam(['payer', 'payer2'], 'family', 100), gB: fam(['payer']) },
      billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 }, payer2: { groupId: 'gA', tier: 'family', at: 90 } },
    })
    await bindSubscription(s.db, 'payer', 'gB', 'premium', 200)
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('family')
  })

  it('a member whose own subscription ended does not keep family A premium', async () => {
    const s = fakeDb({
      familyGroups: { gA: fam(['payer', 'ex'], 'premium', 100), gB: fam(['payer']) },
      billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 }, ex: { groupId: 'gA', tier: 'free', at: 50 } },
    })
    await bindSubscription(s.db, 'payer', 'gB', 'premium', 200)
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
  })

  it('renewal in the same family changes nothing else', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer'], 'premium', 100) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    await bindSubscription(s.db, 'payer', 'gA', 'premium', 300)
    expect(s.tiers).toEqual([['gA', 'premium', 300]])
  })

  it('a stale or repeated event for this user changes nothing (retry, reordering)', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['other'], 'premium', 100), gB: fam(['payer']) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    expect(await bindSubscription(s.db, 'payer', 'gB', 'premium', 100)).toBe(false)
    expect(await bindSubscription(s.db, 'payer', 'gB', 'premium', 50)).toBe(false)
    expect(s.tiers).toEqual([])
    expect(s.tree.billing.payer.groupId).toBe('gA')
  })

  it.each([['bad/uid', 'gA'], ['payer', 'g/../x'], ['payer', 'g.json'], ['', 'gA'], ['payer', '']])('refuses uid %j group %j without any write', async (u, g) => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer']) } })
    expect(await bindSubscription(s.db, u, g, 'premium', 100)).toBe(false)
    expect(s.tiers).toEqual([])
    expect(s.tree.billing).toBeUndefined()
  })
})

describe('endSubscription', () => {
  it('expiry after moving releases the BOUND family, not only the current one (old code: A stayed premium)', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['other'], 'premium', 100), gC: fam(['payer']) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    // payer now sits in gC (never paid for), the subscription was bound to gA
    expect(await endSubscription(s.db, 'payer', 'gC', 200)).toBe('gA')
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
    expect(s.tree.billing.payer).toEqual({ groupId: 'gA', tier: 'free', at: 200 })
  })

  it('a subscription from before task 222 (no binding) falls back to the current family, as before', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer'], 'premium', 100) } })
    expect(await endSubscription(s.db, 'payer', 'gA', 200)).toBe('gA')
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
  })

  it('no binding and no family: nothing happens', async () => {
    const s = fakeDb({})
    expect(await endSubscription(s.db, 'payer', null, 200)).toBeNull()
    expect(s.tiers).toEqual([])
  })

  it('a stale expiry (older than the last binding) changes nothing', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer'], 'premium', 300) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 300 } } })
    expect(await endSubscription(s.db, 'payer', 'gA', 250)).toBeNull()
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('premium')
  })
})

describe('task 222 A-ada-6: an EXPIRATION while the entitlement is still active', () => {
  it('rebinds the family to the active tier instead of dropping it to free (old code: free)', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer'], 'premium', 100) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    // monthly expired after a switch to yearly: the entitlement is still active on "yearly"
    expect(await endSubscription(s.db, 'payer', 'gA', 200, 'family')).toBeNull()
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('family')
    expect(s.tree.billing.payer).toEqual({ groupId: 'gA', tier: 'family', at: 200 })
  })
  it('releases as before when RevenueCat says nothing is active', async () => {
    const s = fakeDb({ familyGroups: { gA: fam(['payer'], 'premium', 100) }, billing: { payer: { groupId: 'gA', tier: 'premium', at: 100 } } })
    expect(await endSubscription(s.db, 'payer', 'gA', 200, null)).toBe('gA')
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
  })
})

describe('activeTier', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z')
  const doc = (e: unknown) => ({ subscriber: { entitlements: { [ENTITLEMENT_ID]: e } } })
  it.each([
    [doc({ expires_date: '2027-01-01T00:00:00Z', product_identifier: 'yearly' }), 'family'],
    [doc({ expires_date: '2026-12-05T00:00:00Z', product_identifier: 'monthly' }), 'premium'],
    [doc({ expires_date: null, product_identifier: 'lifetime' }), 'family'],
    [doc({ expires_date: null, product_identifier: 'weird' }), 'premium'],
    [doc({ expires_date: '2026-12-01T00:00:00Z', product_identifier: 'yearly' }), null],
    [doc({ expires_date: 'not a date', product_identifier: 'yearly' }), null],
    [doc({ product_identifier: 'yearly' }), null],
    [{ subscriber: { entitlements: { other: { expires_date: null } } } }, null],
    [{}, null], [null, null], ['x', null],
  ])('%j → %s', (d, want) => expect(activeTier(d, NOW)).toBe(want))
})

describe('releaseGroup', () => {
  it(`checks at most ${MAX_MEMBERS_CHECKED} members and skips member keys that are not plain uids`, async () => {
    const members = Array.from({ length: MAX_MEMBERS_CHECKED + 10 }, (_, i) => `m${i}`)
    const s = fakeDb({ familyGroups: { gA: fam([...members, 'late'], 'premium', 1) }, billing: { late: { groupId: 'gA', tier: 'premium', at: 1 } } })
    let reads = 0
    const get = s.db.get
    s.db.get = async p => { reads++; return get(p) }
    await releaseGroup(s.db, 'payer', 'gA', 5)
    expect(reads).toBeLessThanOrEqual(MAX_MEMBERS_CHECKED + 1)
    expect(s.tree.familyGroups.gA.subscriptionTier).toBe('free')
  })
})

describe('copies', () => {
  it('reconcile-subscription/billing.ts is identical to revenuecat-webhook/billing.ts', () => {
    const a = readFileSync(join(__dirname, 'billing.ts'), 'utf8')
    const b = readFileSync(join(__dirname, '..', 'reconcile-subscription', 'billing.ts'), 'utf8')
    expect(b).toBe(a)
  })
})
