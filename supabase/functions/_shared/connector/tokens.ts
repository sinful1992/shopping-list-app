// Access tokens for the hosted Claude connector (task 220, CONTRACT Interface A).
//
// connector-auth mints them with signAccessToken; connector-mcp checks them with
// verifyAccessToken, then reads the grant (that part is the resource server's).
// No imports, so the same file runs in Deno (edge functions) and in jest (node).

export type Scope = 'lists:read' | 'lists:write' | 'lists:delete'
export const SCOPES: readonly Scope[] = ['lists:read', 'lists:write', 'lists:delete']

export interface AccessClaims {
  iss: string
  aud: string
  sub: string
  client_id: string
  gid: string
  scope: string
  iat: number
  exp: number
  jti: string
}

export const ACCESS_TOKEN_TTL_S = 600
export const CLOCK_SKEW_S = 30
const MAX_TOKEN_LENGTH = 4096
const MAX_CLIENT_ID_LENGTH = 2048

/** code 'invalid_token' = the caller sent a bad token (401); 'server_error' = our config is broken (500). */
export class TokenError extends Error {
  readonly code: 'invalid_token' | 'server_error'
  constructor(code: 'invalid_token' | 'server_error', message?: string) {
    super(message ?? code)
    this.name = 'TokenError'
    this.code = code
  }
}

function env(name: string): string {
  return (globalThis as { Deno?: { env: { get(n: string): string | undefined } } }).Deno?.env.get(name) || ''
}

export const ISSUER: string = env('CONNECTOR_ISSUER')
export const MCP_URL: string = env('CONNECTOR_MCP_URL')

/** RTDB-safe key: the same rule as 219's isSafeKey (mcp/src/firebase.ts). */
export function isSafeKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 768 && !/[.#$[\]/\x00-\x1f\x7f]/.test(key)
}

/** Parses a scope string into its scopes. Throws on unknown, repeated or no scopes. */
export function parseScope(scope: unknown): Scope[] {
  if (typeof scope !== 'string' || scope.length === 0 || scope.length > 100) throw new TokenError('invalid_token', 'bad scope')
  const parts = scope.split(' ')
  const seen = new Set<string>()
  for (const p of parts) {
    if (!(SCOPES as readonly string[]).includes(p) || seen.has(p)) throw new TokenError('invalid_token', 'bad scope')
    seen.add(p)
  }
  return parts as Scope[]
}

// ---------- base64url ----------

function bytesToB64url(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new TokenError('invalid_token', 'bad encoding')
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

function jsonPart(obj: unknown): string {
  return bytesToB64url(enc.encode(JSON.stringify(obj)))
}

function parseJsonObject(part: string): Record<string, unknown> {
  let v: unknown
  try { v = JSON.parse(dec.decode(b64urlToBytes(part))) } catch { throw new TokenError('invalid_token', 'bad json') }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new TokenError('invalid_token', 'bad json')
  return v as Record<string, unknown>
}

// ---------- keys ----------

interface KeySet { signKid: string; sign: CryptoKey; verify: Map<string, CryptoKey> }
let _keysFor: string | null = null
let _keys: Promise<KeySet> | null = null

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' } as const

async function loadKeys(raw: string): Promise<KeySet> {
  const bad = (why: string) => new TokenError('server_error', `CONNECTOR_SIGNING_JWK: ${why}`)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw bad('not JSON') }
  const keys = (parsed as { keys?: unknown })?.keys
  if (!Array.isArray(keys) || keys.length === 0) throw bad('no keys')
  const verify = new Map<string, CryptoKey>()
  let sign: CryptoKey | null = null
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as Record<string, unknown>
    if (typeof k !== 'object' || k === null || k.kty !== 'EC' || k.crv !== 'P-256' ||
        typeof k.x !== 'string' || typeof k.y !== 'string') throw bad(`key ${i} is not an EC P-256 JWK`)
    if (!isSafeKey(k.kid) || k.kid.length > 64) throw bad(`key ${i} has no usable kid`)
    if (verify.has(k.kid)) throw bad(`kid ${k.kid} repeats`)
    const pub = { kty: 'EC', crv: 'P-256', x: k.x, y: k.y, ext: true }
    try {
      verify.set(k.kid, await crypto.subtle.importKey('jwk', pub, ALG, false, ['verify']))
      if (i === 0) {
        if (typeof k.d !== 'string') throw bad('the first key must hold the private part')
        sign = await crypto.subtle.importKey('jwk', { ...pub, d: k.d }, ALG, false, ['sign'])
      }
    } catch (e) {
      if (e instanceof TokenError) throw e
      throw bad(`key ${i} does not import`)
    }
  }
  return { signKid: (keys[0] as { kid: string }).kid, sign: sign as CryptoKey, verify }
}

function keys(): Promise<KeySet> {
  const raw = env('CONNECTOR_SIGNING_JWK')
  if (!raw) return Promise.reject(new TokenError('server_error', 'CONNECTOR_SIGNING_JWK is not set'))
  if (raw !== _keysFor || !_keys) {
    _keysFor = raw
    _keys = loadKeys(raw)
    _keys.catch(() => { if (_keysFor === raw) { _keysFor = null; _keys = null } })
  }
  return _keys
}

function config(): void {
  if (!ISSUER || !MCP_URL) throw new TokenError('server_error', 'CONNECTOR_ISSUER / CONNECTOR_MCP_URL not set')
}

// ---------- sign / verify ----------

function randomId(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return bytesToB64url(b)
}

function checkIdentity(sub: unknown, client_id: unknown, gid: unknown, code: 'invalid_token' | 'server_error'): void {
  if (!isSafeKey(sub)) throw new TokenError(code, 'bad sub')
  if (!isSafeKey(gid)) throw new TokenError(code, 'bad gid')
  if (typeof client_id !== 'string' || client_id.length === 0 || client_id.length > MAX_CLIENT_ID_LENGTH) {
    throw new TokenError(code, 'bad client_id')
  }
}

/** now = ms since epoch (default Date.now()). Returns a compact JWS: header {alg ES256, typ at+jwt, kid}. */
export async function signAccessToken(
  c: Omit<AccessClaims, 'iss' | 'aud' | 'iat' | 'exp' | 'jti'>,
  now: number = Date.now(),
): Promise<string> {
  config()
  checkIdentity(c.sub, c.client_id, c.gid, 'server_error')
  try { parseScope(c.scope) } catch { throw new TokenError('server_error', 'bad scope') }
  const k = await keys()
  const iat = Math.floor(now / 1000)
  const claims: AccessClaims = {
    iss: ISSUER, aud: MCP_URL, sub: c.sub, client_id: c.client_id, gid: c.gid, scope: c.scope,
    iat, exp: iat + ACCESS_TOKEN_TTL_S, jti: randomId(),
  }
  const input = `${jsonPart({ alg: 'ES256', typ: 'at+jwt', kid: k.signKid })}.${jsonPart(claims)}`
  const sig = new Uint8Array(await crypto.subtle.sign(SIGN_ALG, k.sign, enc.encode(input)))
  return `${input}.${bytesToB64url(sig)}`
}

/**
 * ES256 only. Checks header, kid, signature, iss, aud, iat/exp (30 s skew, exp - iat = 600) and claim shapes.
 * now = ms since epoch. Throws TokenError('invalid_token') for any bad token, TokenError('server_error') when
 * our own keys or env are missing or broken.
 */
export async function verifyAccessToken(jwt: string, now: number = Date.now()): Promise<AccessClaims> {
  config()
  const k = await keys()
  const invalid = (why: string) => new TokenError('invalid_token', why)
  if (typeof jwt !== 'string' || jwt.length > MAX_TOKEN_LENGTH) throw invalid('bad token')
  const parts = jwt.split('.')
  if (parts.length !== 3) throw invalid('bad token')
  const [h, p, s] = parts

  const header = parseJsonObject(h)
  const hk = Object.keys(header).sort().join(',')
  if (hk !== 'alg,kid,typ' || header.alg !== 'ES256' || header.typ !== 'at+jwt') throw invalid('bad header')
  const key = typeof header.kid === 'string' ? k.verify.get(header.kid) : undefined
  if (!key) throw invalid('unknown kid')

  const sig = b64urlToBytes(s)
  if (sig.length !== 64) throw invalid('bad signature')
  let ok = false
  try { ok = await crypto.subtle.verify(SIGN_ALG, key, sig, enc.encode(`${h}.${p}`)) } catch { ok = false }
  if (!ok) throw invalid('bad signature')

  const c = parseJsonObject(p)
  if (c.iss !== ISSUER) throw invalid('bad iss')
  if (c.aud !== MCP_URL) throw invalid('bad aud')
  checkIdentity(c.sub, c.client_id, c.gid, 'invalid_token')
  parseScope(c.scope)
  if (!isSafeKey(c.jti) || (c.jti as string).length > 128) throw invalid('bad jti')
  if (!Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp)) throw invalid('bad times')
  const iat = c.iat as number, exp = c.exp as number
  if (exp - iat !== ACCESS_TOKEN_TTL_S) throw invalid('bad lifetime')
  const t = now / 1000
  if (t > exp + CLOCK_SKEW_S) throw invalid('expired')
  if (iat > t + CLOCK_SKEW_S) throw invalid('issued in the future')

  return {
    iss: c.iss as string, aud: c.aud as string, sub: c.sub as string, client_id: c.client_id as string,
    gid: c.gid as string, scope: c.scope as string, iat, exp, jti: c.jti as string,
  }
}
