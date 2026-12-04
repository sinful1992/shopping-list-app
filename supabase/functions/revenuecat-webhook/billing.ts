// Which family a paying user's subscription is bound to (task 222, ATTACK-REPORT A9).
//
// Before: the webhook and reconcile-subscription set the tier of the payer's CURRENT family only. A payer who
// joined family A (A → premium), left and joined B (B → premium) left A premium for ever: EXPIRATION later only
// downgraded B. One purchase could upgrade any number of families.
// Now `billing/<uid>` = {groupId, tier, at} records the one family a subscription pays for. It is written only by
// these functions with the admin key; the root rule ".read/.write": false keeps every app user out of it.
// Moving the subscription to a new family releases the old one: it drops to free unless another member of it
// still pays for it.
//
// This file is copied verbatim to reconcile-subscription/billing.ts (the Supabase bundler does not resolve
// imports outside a function's folder); billing.test.ts fails if the copies differ.

export interface BillingDb {
  get(path: string): Promise<unknown>
  patch(path: string, value: Record<string, unknown>): Promise<void>
  /** The ratcheted tier write: false when an equal or newer event already set this family's tier. */
  setTier(groupId: string, tier: string, at: number): Promise<boolean>
}

export interface BillingRec { groupId?: unknown; tier?: unknown; at?: unknown }

const SAFE = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_UID = /^[A-Za-z0-9_\-:@]{1,128}$/

/** At most this many members are checked for another payer (a family is small; this bounds a crafted one). */
export const MAX_MEMBERS_CHECKED = 50

async function rec(db: BillingDb, uid: string): Promise<BillingRec | null> {
  const r = await db.get(`/billing/${uid}`)
  return r && typeof r === 'object' ? r as BillingRec : null
}

/** An event older than (or as old as) the last one recorded for this user changes nothing (retries, reordering). */
function stale(prev: BillingRec | null, at: number): boolean {
  return !!prev && typeof prev.at === 'number' && at <= prev.at
}

/** True when a member other than `uid` still pays for `groupId`. */
async function otherPayer(db: BillingDb, uid: string, groupId: string): Promise<boolean> {
  const members = await db.get(`/familyGroups/${groupId}/memberIds`)
  if (!members || typeof members !== 'object') return false
  for (const m of Object.keys(members).slice(0, MAX_MEMBERS_CHECKED)) {
    if (m === uid || !SAFE_UID.test(m)) continue
    const b = await rec(db, m)
    if (b && b.groupId === groupId && typeof b.tier === 'string' && b.tier !== 'free') return true
  }
  return false
}

/** The family `uid`'s subscription stops paying for: free, unless another member still pays for it. */
export async function releaseGroup(db: BillingDb, uid: string, groupId: string, at: number): Promise<void> {
  if (!SAFE.test(groupId)) return
  if (await otherPayer(db, uid, groupId)) return
  await db.setTier(groupId, 'free', at)
}

/**
 * `uid` pays `tier` for `groupId` from `at`. A different family bound before is released first. Returns whether
 * the new family's tier was written (false for a stale event).
 */
export async function bindSubscription(db: BillingDb, uid: string, groupId: string, tier: string, at: number): Promise<boolean> {
  if (!SAFE_UID.test(uid) || !SAFE.test(groupId)) return false
  const prev = await rec(db, uid)
  if (stale(prev, at)) return false
  if (prev && typeof prev.groupId === 'string' && prev.groupId !== groupId) await releaseGroup(db, uid, prev.groupId, at)
  const wrote = await db.setTier(groupId, tier, at)
  await db.patch(`/billing/${uid}`, { groupId, tier, at })
  return wrote
}

/** RevenueCat entitlement that unlocks premium, and product → tier (same as the app and reconcile-subscription). */
export const ENTITLEMENT_ID = 'Family shopping list pro'
export const PRODUCT_TIER_MAP: Record<string, string> = { monthly: 'premium', yearly: 'family', lifetime: 'family' }

/**
 * The tier a RevenueCat subscriber document (GET /v1/subscribers/<uid>) still pays for right now, or null. Task 222
 * A-ada-6: one product's EXPIRATION (plan change, a second product, a patched app logged in as this uid) must not
 * drop a family whose entitlement is still active.
 */
export function activeTier(rcData: unknown, nowMs: number): string | null {
  const e = (rcData as { subscriber?: { entitlements?: Record<string, { expires_date?: unknown; product_identifier?: unknown }> } })
    ?.subscriber?.entitlements?.[ENTITLEMENT_ID]
  if (!e || typeof e !== 'object') return null
  const active = e.expires_date === null || (typeof e.expires_date === 'string' && Date.parse(e.expires_date) > nowMs)
  if (!active) return null
  return typeof e.product_identifier === 'string' ? PRODUCT_TIER_MAP[e.product_identifier] ?? 'premium' : 'premium'
}

/**
 * `uid`'s subscription ended. The family it was bound to is released; with no binding yet (a subscription from
 * before task 222) `fallbackGroupId`, the payer's current family, is used as before. `stillActive` is activeTier() of
 * the subscriber read just now: when it is a tier, the entitlement has NOT ended, so the family is rebound to that
 * tier instead of released.
 */
export async function endSubscription(db: BillingDb, uid: string, fallbackGroupId: string | null, at: number,
  stillActive: string | null = null): Promise<string | null> {
  if (!SAFE_UID.test(uid)) return null
  const prev = await rec(db, uid)
  if (stale(prev, at)) return null
  const groupId = prev && typeof prev.groupId === 'string' && SAFE.test(prev.groupId) ? prev.groupId : fallbackGroupId
  if (!groupId || !SAFE.test(groupId)) return null
  if (stillActive) {
    await bindSubscription(db, uid, groupId, stillActive, at)
    return null
  }
  await releaseGroup(db, uid, groupId, at)
  await db.patch(`/billing/${uid}`, { groupId, tier: 'free', at })
  return groupId
}
