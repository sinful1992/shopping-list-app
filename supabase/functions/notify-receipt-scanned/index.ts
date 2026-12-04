import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.23.8'
import { assertGroupMember, groupMemberIds, onlyCurrentMembers, verifyFirebaseIdToken } from './firebaseAuth.ts'

const FIREBASE_SERVICE_ACCOUNT = Deno.env.get('FIREBASE_SERVICE_ACCOUNT')!
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!


// Parse the Firebase service account JSON
const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT)

// Function to get OAuth2 access token for FCM
async function getAccessToken(): Promise<string> {
  const jwtHeader = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))

  const now = Math.floor(Date.now() / 1000)
  const jwtClaimSet = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  }
  const jwtClaimSetEncoded = btoa(JSON.stringify(jwtClaimSet))

  const signatureInput = `${jwtHeader}.${jwtClaimSetEncoded}`

  // Import private key
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(serviceAccount.private_key),
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['sign']
  )

  // Sign the JWT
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

  // Exchange JWT for access token
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  })

  const tokenData = await tokenResponse.json()
  return tokenData.access_token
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

// --- Request validation (inlined; the Supabase bundler does not resolve
// ../_shared imports). hard = would-500-today set → 400; strict = length caps
// shadow-logged post-auth, never rejected, so no shipped client regresses.
const notifyHard = z.object({
  // user_id is a Firebase Auth UID and family_group_id is a push() key — neither
  // is a UUID. list_id is a client-generated list UUID, but validated only as a
  // non-empty string for consistency with the other Firebase-shaped IDs.
  user_id: z.string().min(1),
  family_group_id: z.string().min(1),
  list_id: z.string().min(1),
}).passthrough()

const notifyStrict = z.object({
  list_id: z.string().uuid(),
  store_name: z.string().max(100).optional(),
  list_name: z.string().max(200).optional(),
  user_name: z.string().max(100).optional(),
  item_count: z.number().int().min(0).max(10000).optional(),
  total_amount: z.number().min(0).max(1000000).nullable().optional(),
  currency: z.string().max(8).optional(),
}).passthrough()

const SHADOW_SAMPLE_RATE = 0.1

function strictIssues(schema: z.ZodTypeAny, body: unknown): { rule: string; field: string }[] {
  const r = schema.safeParse(body)
  if (r.success) return []
  return r.error.issues.map((i) => ({ rule: i.code, field: i.path.join('.') || '(root)' }))
}

async function shadowLog(
  supabase: ReturnType<typeof createClient>,
  fn: string,
  issues: { rule: string; field: string }[],
): Promise<void> {
  if (issues.length === 0) return
  if (Math.random() > SHADOW_SAMPLE_RATE) return
  try {
    await supabase
      .from('validation_shadow_log')
      .insert(issues.map((i) => ({ fn, rule: i.rule, field: i.field })))
  } catch (_e) { /* never fail the request on a diagnostic log error */ }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// --- Per-UID rate limiting (inlined; the Supabase bundler does not resolve
// ../_shared imports). Postgres fixed-window counter keyed on the verified uid.
// Abuse/cost protection only — fails OPEN so a limiter blip never denies a legit
// caller; a working limiter caps spam. ---
async function checkRateLimit(
  supabase: ReturnType<typeof createClient>,
  uid: string,
  fn: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc('check_rate_limit', {
      p_uid: uid, p_fn: fn, p_window_seconds: windowSeconds,
    })
    if (error) { console.error('rate-limit rpc error:', error.message); return true }
    return typeof data === 'number' ? data <= limit : true
  } catch (e) {
    console.error('rate-limit check failed:', (e as Error).message)
    return true
  }
}
function rateLimited(): Response {
  return new Response(
    JSON.stringify({ error: 'Too many requests' }),
    { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': '60' } }
  )
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    if (req.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed' }),
        { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const body = await req.json()
    const { idToken, family_group_id, user_id, user_name, store_name, list_id, item_count, total_amount, currency } = body

    if (!notifyHard.safeParse(body).success) {
      return new Response(
        JSON.stringify({ error: 'Invalid request body' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // A caller may only announce their own purchase, to a group they belong to.
    // Otherwise anyone could spam push notifications to arbitrary families.
    let callerUid: string
    try {
      callerUid = await verifyFirebaseIdToken(idToken)
      if (user_id !== callerUid) {
        return new Response(
          JSON.stringify({ error: 'Forbidden: user_id does not match authenticated user' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      await assertGroupMember(callerUid, family_group_id)
    } catch (authError) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized', detail: (authError as Error).message }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Create Supabase client
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

    // Per-UID rate limit (post-auth, keyed on the verified caller).
    if (!(await checkRateLimit(supabase, callerUid, 'notify-receipt-scanned', 5, 60))) {
      return rateLimited()
    }

    // Shadow-log stricter-rule violations (post-auth, sampled). Never rejects.
    await shadowLog(supabase, 'notify-receipt-scanned', strictIssues(notifyStrict, body))

    // Get all device tokens for the family group (excluding the shopper)
    const { data: allTokens, error } = await supabase
      .from('device_tokens')
      .select('fcm_token, user_id')
      .eq('family_group_id', family_group_id)
      .neq('user_id', user_id)

    if (error) {
      console.error('Error fetching tokens:', error)
      throw error
    }

    // Only people still in the family: tokens are not removed when someone leaves, so without this an
    // ex-member kept getting the family's notifications (task 222). If the members can't be read, send nothing.
    let members: Set<string>
    try {
      members = await groupMemberIds(family_group_id)
    } catch (e) {
      console.error('member read failed:', (e as Error).message)
      return new Response(JSON.stringify({ message: 'Members unavailable; nothing sent' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 503,
      })
    }
    const { send: tokens, gone } = onlyCurrentMembers(allTokens ?? [], members)
    if (gone.length > 0) {
      const { error: goneError } = await supabase
        .from('device_tokens')
        .delete()
        .eq('family_group_id', family_group_id)
        .in('user_id', [...new Set(gone.map((t) => t.user_id))])
      if (goneError) console.error('Failed to delete tokens of former members:', goneError.message)
    }

    if (!tokens || tokens.length === 0) {
      return new Response(JSON.stringify({ message: 'No tokens found' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      })
    }

    // Get OAuth2 access token
    const accessToken = await getAccessToken()

    // Get project ID from service account
    const projectId = serviceAccount.project_id

    const displayName = (typeof user_name === 'string' && user_name) ? user_name : 'A family member'
    const count = typeof item_count === 'number' && Number.isFinite(item_count) && item_count > 0
      ? Math.floor(item_count)
      : null
    const countText = count != null ? `${count} item${count === 1 ? '' : 's'}` : 'some items'
    const totalText = typeof total_amount === 'number' && Number.isFinite(total_amount) && total_amount > 0
      ? `${typeof currency === 'string' ? currency : ''}${total_amount.toFixed(2)}`
      : null
    const bodyParts: string[] = []
    if (typeof store_name === 'string' && store_name) bodyParts.push(store_name)
    if (totalText) bodyParts.push(totalText)
    const notificationBody = bodyParts.length > 0 ? bodyParts.join(' · ') : 'Tap to see what they bought'

    // Send FCM notification to all family members using V1 API
    const fcmPromises = tokens.map((tokenData) => {
      const message = {
        message: {
          token: tokenData.fcm_token,
          notification: {
            title: `🧾 ${displayName} just bought ${countText}`,
            body: notificationBody,
          },
          android: {
            priority: 'normal',
            notification: {
              channel_id: 'shopping_updates',
              color: '#34C759',
              sound: 'default',
            },
          },
          data: {
            type: 'receipt_scanned',
            listId: String(list_id),
            user_name: displayName,
          },
        },
      }

      return fetch(
        `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(message),
        }
      )
    })

    const responses = await Promise.all(fcmPromises)

    // Check for errors and collect stale tokens
    let successCount = 0
    let errorCount = 0
    const staleTokens: string[] = []

    for (let i = 0; i < responses.length; i++) {
      const response = responses[i]
      if (response.ok) {
        successCount++
      } else {
        errorCount++
        const errorText = await response.text()
        console.error('FCM error:', errorText)

        if (errorText.includes('UNREGISTERED') || errorText.includes('NOT_FOUND') || errorText.includes('not a valid FCM registration token')) {
          staleTokens.push(tokens[i].fcm_token)
        }
      }
    }

    // Delete stale tokens
    if (staleTokens.length > 0) {
      const { error: deleteError } = await supabase
        .from('device_tokens')
        .delete()
        .in('fcm_token', staleTokens)

      if (deleteError) {
        console.error('Failed to delete stale tokens:', deleteError)
      } else {
        console.log(`Deleted ${staleTokens.length} stale tokens`)
      }
    }

    return new Response(
      JSON.stringify({
        message: `Sent notifications to ${successCount} devices (${errorCount} failed, ${staleTokens.length} stale tokens deleted)`,
        total: tokens.length,
        success: successCount,
        failed: errorCount,
        staleDeleted: staleTokens.length,
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      }
    )
  } catch (error) {
    console.error('Error:', error)
    return new Response(JSON.stringify({ error: 'Internal error' }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500,
    })
  }
})
