// Firebase ID-token check for connector-auth (task 220). Like _shared/firebaseAuth.ts, but it also returns
// auth_time (the consent needs a recent sign-in, AS-T8a) and never reads FIREBASE_SERVICE_ACCOUNT (OPS-T10c):
// the project id is passed in by index.ts.
import type { IdTokenInfo } from './handler.ts'

export const JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
const MAX_TOKEN = 4096
const SKEW_S = 300

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad encoding')
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
const part = (s: string) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)))

export function createIdTokenVerifier(opts: { projectId: string; fetch?: FetchLike; now?: () => number }) {
  const fetchFn = opts.fetch ?? ((u: string, i?: RequestInit) => fetch(u, i))
  const now = opts.now ?? Date.now
  let keys: Record<string, CryptoKey> = {}
  let keysUntil = 0
  let loading: Promise<void> | null = null

  async function load(): Promise<void> {
    const res = await fetchFn(JWK_URL)
    if (!res.ok) throw new Error('signing keys unavailable')
    const body = await res.json() as { keys?: Array<Record<string, unknown>> }
    const next: Record<string, CryptoKey> = {}
    for (const k of body.keys || []) {
      if (typeof k.kid !== 'string' || k.kty !== 'RSA') continue
      try {
        next[k.kid] = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, ext: true } as JsonWebKey,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
      } catch { /* skip an unusable key */ }
    }
    const age = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '')
    keys = next
    keysUntil = now() + Math.min(Number(age?.[1] ?? 3600), 6 * 3600) * 1000
  }

  async function key(kid: string): Promise<CryptoKey | undefined> {
    if (now() > keysUntil || !keys[kid]) {
      if (!loading) loading = load().finally(() => { loading = null })
      await loading
    }
    return keys[kid]
  }

  return async function verify(idToken: string): Promise<IdTokenInfo> {
    const projectId = opts.projectId
    if (!projectId) throw new Error('project id not configured')
    if (typeof idToken !== 'string' || idToken.length > MAX_TOKEN) throw new Error('bad token')
    const parts = idToken.split('.')
    if (parts.length !== 3) throw new Error('bad token')
    let header: Record<string, unknown>, p: Record<string, unknown>, sig: Uint8Array<ArrayBuffer>
    try { header = part(parts[0]); p = part(parts[1]); sig = b64urlToBytes(parts[2]) } catch { throw new Error('bad token') }
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('bad header')
    const k = await key(header.kid)
    if (!k) throw new Error('unknown key')
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', k, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
    if (!ok) throw new Error('bad signature')
    const t = Math.floor(now() / 1000)
    if (!p || typeof p !== 'object') throw new Error('bad claims')
    if (typeof p.exp !== 'number' || p.exp <= t) throw new Error('expired')
    if (typeof p.iat !== 'number' || p.iat > t + SKEW_S) throw new Error('bad iat')
    if (p.aud !== projectId) throw new Error('bad aud')
    if (p.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('bad iss')
    if (typeof p.sub !== 'string' || !p.sub || p.sub.length > 128) throw new Error('bad sub')
    if (typeof p.auth_time !== 'number' || p.auth_time > t + SKEW_S) throw new Error('bad auth_time')
    return { uid: p.sub, auth_time: p.auth_time, ...(typeof p.email === 'string' ? { email: p.email } : {}) }
  }
}
