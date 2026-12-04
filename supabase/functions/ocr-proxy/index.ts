import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { buildUpstreamForm } from './upstreamForm.ts'
import { pickIdToken, shouldRefetchKeys, underOcrLimits } from './auth.ts'

// Server-side hop between the app and the self-hosted PaddleOCR Space.
//
// The app used to call the Space directly with a shared secret compiled into
// the bundle, which meant the secret was readable by anyone with the APK or
// the public repo. Here the secret lives only in this function's environment:
// the caller proves identity with a Firebase ID token instead, so a leaked
// build grants nothing that a signed-in user does not already have.

const OCR_SERVER_URL = (Deno.env.get('OCR_SERVER_URL') || '').replace(/\/+$/, '')
const OCR_SHARED_SECRET = Deno.env.get('OCR_SHARED_SECRET') || ''
const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '')
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''

/** One bump of the shared Postgres fixed-window counter (check_rate_limit); null when the limiter failed. */
async function bumpLimit(uid: string, fn: string, windowS: number): Promise<number | null> {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return null
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/check_rate_limit`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_uid: uid, p_fn: fn, p_window_seconds: windowS }),
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) { console.error('rate-limit rpc failed:', r.status); return null }
    const n = await r.json()
    return typeof n === 'number' ? n : null
  } catch (e) {
    console.error('rate-limit check failed:', (e as Error).name)
    return null
  }
}

// Supabase edge functions cap the request body well below the Space's own
// 15MB limit (the platform limit is ~10MB and undocumented). The app caps
// captures at 4096px to stay clear of this; the check is here so an
// oversized upload fails with a readable error rather than a platform 413.
const MAX_UPLOAD_BYTES = 9 * 1024 * 1024

// Inside the app's own 120s OCR timeout and the 150s platform wall clock, so
// a hung Space ends in a readable 504 the app sees, not a client abort or a
// function killed mid-request.
const UPSTREAM_TIMEOUT_MS = 110_000

// --- Firebase ID-token verification (inlined; the Supabase bundler does not
// resolve ../_shared imports for these functions) ---
const _authProjectId: string = (() => {
  const explicit = Deno.env.get('FIREBASE_PROJECT_ID')
  if (explicit) return explicit
  try {
    return JSON.parse(Deno.env.get('FIREBASE_SERVICE_ACCOUNT') || '{}').project_id || ''
  } catch {
    return ''
  }
})()
const _authJwkUrl =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
let _authKeyCache: Record<string, CryptoKey> = {}
let _authKeyExpiry = 0
let _authKeyFetchedAt = 0

function _authB64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function _authB64urlToString(s: string): string {
  return new TextDecoder().decode(_authB64urlToBytes(s))
}

async function _authLoadKeys(): Promise<void> {
  _authKeyFetchedAt = Date.now()
  const res = await fetch(_authJwkUrl)
  if (!res.ok) throw new Error('Failed to fetch Firebase signing keys')
  const jwks = await res.json()
  const next: Record<string, CryptoKey> = {}
  for (const jwk of jwks.keys || []) {
    try {
      next[jwk.kid] = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
      )
    } catch { /* skip unusable key */ }
  }
  _authKeyCache = next
  _authKeyExpiry = Date.now() + 3600_000
}

async function _authGetKey(kid: string): Promise<CryptoKey> {
  if (shouldRefetchKeys(Date.now(), _authKeyExpiry, !!_authKeyCache[kid], _authKeyFetchedAt)) {
    await _authLoadKeys()
  }
  const key = _authKeyCache[kid]
  if (!key) throw new Error('Unknown token key id')
  return key
}

async function verifyFirebaseIdToken(idToken: unknown): Promise<string> {
  if (typeof idToken !== 'string' || !idToken) throw new Error('Missing Firebase ID token')
  if (!_authProjectId) throw new Error('Server misconfigured: project ID unavailable')
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new Error('Malformed ID token')
  // Decoding is its own failure mode: a three-segment string is not
  // necessarily base64url, and neither atob nor JSON.parse produces an error
  // worth returning to a caller. Both collapse to one honest message.
  let header: { alg?: string; kid?: string }
  let payload: { exp?: unknown; iat?: unknown; aud?: unknown; iss?: unknown; sub?: unknown }
  let signature: Uint8Array
  try {
    header = JSON.parse(_authB64urlToString(parts[0]))
    payload = JSON.parse(_authB64urlToString(parts[1]))
    signature = _authB64urlToBytes(parts[2])
  } catch {
    throw new Error('Malformed ID token')
  }
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unexpected token header')
  const key = await _authGetKey(header.kid)
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, signature,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  )
  if (!ok) throw new Error('Invalid token signature')
  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw new Error('Token expired')
  if (typeof payload.iat !== 'number' || payload.iat > now + 300) throw new Error('Token issued-at invalid')
  if (payload.aud !== _authProjectId) throw new Error('Token audience mismatch')
  if (payload.iss !== `https://securetoken.google.com/${_authProjectId}`) throw new Error('Token issuer mismatch')
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Token subject missing')
  return payload.sub
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405)
  }
  if (!OCR_SERVER_URL) {
    return json({ error: 'Server misconfigured: OCR_SERVER_URL unset' }, 500)
  }

  let file: File
  let formToken: string | null = null
  let hints: unknown = null
  try {
    const form = await req.formData()
    const candidate = form.get('file')
    if (!(candidate instanceof File)) {
      return json({ error: 'Missing "file" part in multipart body' }, 400)
    }
    file = candidate
    const tokenPart = form.get('idToken')
    if (typeof tokenPart === 'string') formToken = tokenPart
    hints = form.get('hints')
  } catch {
    return json({ error: 'Malformed multipart body' }, 400)
  }

  // The token is read from the body first: Supabase's gateway has been
  // observed stripping non-standard request headers before the function
  // runs, so X-Firebase-Token alone is not dependable. The header is kept
  // as a fallback for callers that set it. Parsing the body before
  // authenticating costs little — the platform bounds the body size anyway.
  let uid: string
  try {
    uid = await verifyFirebaseIdToken(pickIdToken(formToken, req.headers.get('X-Firebase-Token')))
  } catch (err) {
    return json({ error: (err as Error).message }, 401)
  }
  if (!(await underOcrLimits((fn, windowS) => bumpLimit(uid, fn, windowS)))) {
    return new Response(JSON.stringify({ error: 'Too many scans; try again later' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '600' },
    })
  }

  if (file.size === 0) {
    return json({ error: 'Empty file uploaded' }, 400)
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return json(
      { error: `Upload too large — limit is ${MAX_UPLOAD_BYTES / (1024 * 1024)}MB` },
      413,
    )
  }

  // Rebuild the multipart body rather than streaming the original through:
  // formData() has already consumed it, and the Space reads only "file" and
  // the optional "hints".
  const upstreamForm = buildUpstreamForm(file, hints)

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (OCR_SHARED_SECRET) headers['X-OCR-Key'] = OCR_SHARED_SECRET

  // Preserve the caller's ?debug=1 without forwarding anything else.
  const debug = new URL(req.url).searchParams.get('debug')
  const upstreamUrl = `${OCR_SERVER_URL}/ocr${debug === 'true' || debug === '1' ? '?debug=true' : ''}`

  let upstream: Response
  let text: string
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      body: upstreamForm,
      headers,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    // Inside the try: the timeout also covers reading a slow body.
    text = await upstream.text()
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') {
      return json({ error: 'OCR server timed out' }, 504)
    }
    return json({ error: `OCR server unreachable: ${(err as Error).message}` }, 502)
  }

  return new Response(text, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('Content-Type') || 'application/json' },
  })
})
