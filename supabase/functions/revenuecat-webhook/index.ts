import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { bearerMatches, isEventTime, isSafeKey, isSafeUid } from './guards.ts'
import { activeTier, bindSubscription, endSubscription } from './billing.ts'
import type { BillingDb } from './billing.ts'

// --- Firebase RTDB helpers (inlined to avoid _shared import issues) ---

const FIREBASE_DATABASE_URL = Deno.env.get('FIREBASE_DATABASE_URL')!
const FIREBASE_SERVICE_ACCOUNT = Deno.env.get('FIREBASE_SERVICE_ACCOUNT')!
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

let serviceAccount: any = null
try {
  serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT)
} catch {
  console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT')
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s/g, '')
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

async function getFirebaseAccessToken(): Promise<string> {
  if (!serviceAccount) {
    throw new Error('Firebase service account not configured')
  }

  const jwtHeader = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))

  const now = Math.floor(Date.now() / 1000)
  const jwtClaimSet = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  }
  const jwtClaimSetEncoded = btoa(JSON.stringify(jwtClaimSet))

  const signatureInput = `${jwtHeader}.${jwtClaimSetEncoded}`

  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(serviceAccount.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  )

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signatureInput)
  )

  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

  const jwt = `${signatureInput}.${signatureBase64}`

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  })

  const tokenData = await tokenResponse.json()
  if (!tokenData.access_token) {
    throw new Error(`Failed to get access token: ${JSON.stringify(tokenData)}`)
  }
  return tokenData.access_token
}

async function firebaseGet(path: string): Promise<any> {
  const accessToken = await getFirebaseAccessToken()
  const response = await fetch(
    `${FIREBASE_DATABASE_URL}${path}.json?access_token=${accessToken}`
  )
  if (!response.ok) {
    throw new Error(`Firebase GET failed: ${response.statusText}`)
  }
  return response.json()
}

async function firebaseUpdate(path: string, data: any): Promise<void> {
  const accessToken = await getFirebaseAccessToken()
  const response = await fetch(
    `${FIREBASE_DATABASE_URL}${path}.json?access_token=${accessToken}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }
  )
  if (!response.ok) {
    throw new Error(`Firebase UPDATE failed: ${response.statusText}`)
  }
}

const billingDb: BillingDb = {
  get: firebaseGet,
  patch: firebaseUpdate,
  setTier: (groupId, tier, at) => setFamilyTier(groupId, tier, at),
}

/**
 * The tier `uid` still pays for according to RevenueCat right now, or null (task 222 A-ada-6). Throws when RevenueCat
 * cannot be asked: the webhook then answers 500 and RevenueCat retries, rather than downgrading on a guess.
 */
async function stillActiveTier(uid: string): Promise<string | null> {
  const key = Deno.env.get('REVENUECAT_SECRET_KEY')
  if (!key) throw new Error('REVENUECAT_SECRET_KEY not configured')
  const r = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
  })
  if (!r.ok) throw new Error(`RevenueCat subscriber read failed: ${r.status}`)
  return activeTier(await r.json(), Date.now())
}

// --- Webhook logic ---

const PRODUCT_TIER_MAP: Record<string, string> = {
  monthly: 'premium',
  yearly: 'family',
  lifetime: 'family',
}

const TIER_UPGRADE_EVENTS = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'UNCANCELLATION',
  'PRODUCT_CHANGE',
])

/**
 * The family of a RevenueCat user, or null. The app user id is client-chosen (Purchases.logIn), so it must be a
 * plain uid before it goes into a path, and the stored group id a plain key (task 222 A5): otherwise
 * "attackerUid/x" would read a value the attacker wrote under their own user node and retier another family.
 */
async function lookupFamilyGroupId(appUserId: unknown): Promise<string | null> {
  if (!isSafeUid(appUserId)) {
    console.warn('Skipping a webhook user id that is not a plain uid')
    return null
  }
  const familyGroupId = await firebaseGet(`/users/${appUserId}/familyGroupId`)
  return isSafeKey(familyGroupId) ? familyGroupId : null
}

// --- Idempotency (inlined; the Supabase bundler does not resolve ../_shared
// imports). Claim an event id before processing; release it if processing fails
// so RevenueCat's retry can re-run. Fails OPEN (treat as new → process) on any
// ledger error — the tierUpdatedAt ratchet keeps a reprocess harmless. ---
async function claimEvent(
  supabase: ReturnType<typeof createClient>,
  eventId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('processed_webhook_events')
    .upsert({ event_id: eventId }, { onConflict: 'event_id', ignoreDuplicates: true })
    .select('event_id')
  if (error) {
    console.error('idempotency claim error:', error.message)
    return true
  }
  return !!data && data.length > 0
}
async function releaseEvent(
  supabase: ReturnType<typeof createClient>,
  eventId: string
): Promise<void> {
  try {
    await supabase.from('processed_webhook_events').delete().eq('event_id', eventId)
  } catch (_e) { /* best-effort release */ }
}

async function setFamilyTier(
  familyGroupId: string,
  newTier: string,
  eventTimestampMs: number
): Promise<boolean> {
  const currentTimestamp = await firebaseGet(`/familyGroups/${familyGroupId}/tierUpdatedAt`)

  if (currentTimestamp && eventTimestampMs <= currentTimestamp) {
    console.log(
      `Skipping stale event for group ${familyGroupId}: event=${eventTimestampMs}, current=${currentTimestamp}`
    )
    return false
  }

  await firebaseUpdate(`/familyGroups/${familyGroupId}`, {
    subscriptionTier: newTier,
    tierUpdatedAt: eventTimestampMs,
  })

  console.log(`Set tier=${newTier} for group ${familyGroupId} at ${eventTimestampMs}`)
  return true
}

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 })
  }

  const webhookSecret = Deno.env.get('REVENUECAT_WEBHOOK_SECRET')
  if (!webhookSecret) {
    console.error('REVENUECAT_WEBHOOK_SECRET not configured')
    return new Response('Server misconfigured', { status: 500 })
  }

  if (!bearerMatches(req.headers.get('authorization'), webhookSecret)) {
    console.warn('Unauthorized webhook request')
    return new Response('Unauthorized', { status: 401 })
  }

  let payload: any
  try {
    payload = await req.json()
  } catch {
    return new Response('Invalid JSON', { status: 400 })
  }

  if (!payload?.event) {
    return new Response('Missing event payload', { status: 400 })
  }

  const event = payload.event
  const { id: eventId, type, app_user_id, product_id, event_timestamp_ms } = event

  console.log(`Webhook event: id=${eventId}, type=${type}, user=${app_user_id}, product=${product_id}`)

  // Without a usable time the tierUpdatedAt ratchet cannot order events (an undefined time would drop the
  // ratchet from the PATCH and let a stale event win): acknowledge and write nothing (task 222 A5).
  if (!isEventTime(event_timestamp_ms)) {
    console.warn(`Webhook event ${eventId} has no usable event_timestamp_ms — skipping`)
    return new Response('OK', { status: 200 })
  }

  // Idempotency: claim the event id. A duplicate delivery (RC retry) is acked
  // without reprocessing. The claim is released in the catch below if processing
  // throws, so a failed delivery is retried.
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  if (eventId && !(await claimEvent(supabase, eventId))) {
    console.log(`Duplicate webhook event ${eventId} (${type}) — skipping`)
    return new Response('OK', { status: 200 })
  }

  try {
    if (TIER_UPGRADE_EVENTS.has(type)) {
      if (!product_id) {
        console.warn(`No product_id in ${type} event for user ${app_user_id}`)
        return new Response('OK', { status: 200 })
      }

      const newTier = PRODUCT_TIER_MAP[product_id] || 'premium'
      const familyGroupId = await lookupFamilyGroupId(app_user_id)

      if (!familyGroupId) {
        console.warn(
          `User ${app_user_id} has no familyGroupId — tier will be reconciled when they join a group`
        )
        return new Response('OK', { status: 200 })
      }

      // Bound to this family; a family it paid for before is released (task 222 A9).
      await bindSubscription(billingDb, app_user_id, familyGroupId, newTier, event_timestamp_ms)
      return new Response('OK', { status: 200 })
    }

    if (type === 'TRANSFER') {
      const transferredFrom: unknown[] = Array.isArray(event.transferred_from) ? event.transferred_from.slice(0, 20) : []
      for (const fromUserId of transferredFrom) {
        if (!isSafeUid(fromUserId)) continue
        const released = await endSubscription(billingDb, fromUserId, await lookupFamilyGroupId(fromUserId), event_timestamp_ms,
          await stillActiveTier(fromUserId))
        if (released) console.log(`TRANSFER: released group ${released} (from user ${fromUserId})`)
      }

      if (product_id) {
        const newTier = PRODUCT_TIER_MAP[product_id] || 'premium'
        const toGroupId = await lookupFamilyGroupId(app_user_id)
        if (toGroupId) {
          await bindSubscription(billingDb, app_user_id, toGroupId, newTier, event_timestamp_ms)
        } else {
          console.warn(`TRANSFER destination user ${app_user_id} has no familyGroupId`)
        }
      }

      return new Response('OK', { status: 200 })
    }

    if (type === 'EXPIRATION') {
      // The family the subscription was bound to, not just the payer's current one (task 222 A9).
      const familyGroupId = isSafeUid(app_user_id)
        ? await endSubscription(billingDb, app_user_id, await lookupFamilyGroupId(app_user_id), event_timestamp_ms,
          await stillActiveTier(app_user_id))
        : null
      if (!familyGroupId) {
        console.warn(`EXPIRATION: user ${app_user_id}: nothing released (no family, or the entitlement is still active)`)
      }
      return new Response('OK', { status: 200 })
    }

    if (type === 'CANCELLATION') {
      return new Response('OK', { status: 200 })
    }

    if (type === 'BILLING_ISSUE') {
      console.warn(`BILLING_ISSUE for user ${app_user_id}, product=${product_id}`)
      return new Response('OK', { status: 200 })
    }

    console.log(`Unhandled webhook event type: ${type}`)
    return new Response('OK', { status: 200 })
  } catch (error) {
    console.error(`Webhook error processing ${type} for user ${app_user_id}:`, error)
    // Release the idempotency claim so RevenueCat's retry re-processes this event.
    if (eventId) await releaseEvent(supabase, eventId)
    return new Response('Internal error', { status: 500 })
  }
})
