// Realtime Database client for the Claude connector (task 220, DESIGN §3, CONTRACT Interface B).
//
// Every call goes to the RTDB REST API with the connector's own narrow service-account token AND an
// auth_variable_override, so the database rules run as someone:
//   asUser(uid) → {"uid":"<uid>"}           family data; the rules decide, exactly as for the app
//   asSvc()     → {"uid":"svc:connector"}  server-only records, and only paths under connector/
// There is no unrestricted (admin) connection anywhere in the connector.
//
// One source: scripts/sync-connector.mjs copies this file into each connector function folder
// (the Supabase bundler is fed one folder at a time). Edit here and re-run the script.
//
// Reads only CONNECTOR_DB_SERVICE_ACCOUNT and FIREBASE_DATABASE_URL, never FIREBASE_SERVICE_ACCOUNT (OPS-T10c).

export const SVC_UID = 'svc:connector'
const DB_SCOPE =
  'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email'
/** A Google access token lives 3600 s; reuse one until it has less than this left. */
export const DB_TOKEN_MIN_LEFT_S = 300
/** Firebase Auth uids are at most 128 characters. */
export const MAX_UID = 128
/** Consume-once writes (codes, pending requests, refresh rotation): retry on 412 this often, then fail closed. */
export const CONDITIONAL_TRIES = 3
/**
 * Rate counters get more tries: a counter that failed closed after 3 would 429 a real user during an ordinary
 * burst. It still fails closed (refuses) if it can't count the call (RS-T12d: never under-counts).
 */
export const RATE_TRIES = 12

export type DbErrorCode = 'denied' | 'invalid' | 'unavailable' | 'busy'
export class DbError extends Error {
  constructor(public readonly code: DbErrorCode, message: string) {
    super(message)
    this.name = 'DbError'
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
interface Config { dbUrl: string; query: string; token: () => Promise<string>; fetch: FetchLike; now: () => number }

function env(name: string): string {
  return (globalThis as { Deno?: { env: { get(n: string): string | undefined } } }).Deno?.env.get(name) || ''
}

/** RTDB keys may not contain . # $ [ ] / or control characters (same rule as 219's isSafeKey). */
export function isSafeKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 768 && !/[.#$[\]/\x00-\x1f\x7f]/.test(key)
}

/**
 * A uid we may act as: an allow-list (Firebase Auth issues alphanumeric uids; `_ - : @` allowed for providers),
 * at most 128 characters, and never the server's own identity. Quotes, slashes, dots, spaces and control
 * characters can never reach the override JSON or a path (RS-T2c).
 */
export function isSafeUid(uid: unknown): uid is string {
  return typeof uid === 'string' && /^[A-Za-z0-9_\-:@]{1,128}$/.test(uid) && !uid.startsWith('svc:')
}

function segmentsOf(path: string): string[] {
  if (typeof path !== 'string' || !path) throw new DbError('invalid', 'empty path')
  const segs = path.split('/')
  for (const s of segs) if (!isSafeKey(s)) throw new DbError('invalid', `not a valid id: ${JSON.stringify(s).slice(0, 60)}`)
  return segs
}

// ---- the narrow service-account token ------------------------------------------------------------------

type ServiceAccount = { client_email?: string; private_key?: string }
let _dbToken: { token: string; exp: number } | null = null
let _dbTokenInFlight: Promise<{ token: string; exp: number }> | null = null

function b64url(bytes: Uint8Array | string): string {
  const bin = typeof bytes === 'string' ? unescape(encodeURIComponent(bytes)) : String.fromCharCode(...bytes)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '')
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

async function mintDbToken(fetchFn: FetchLike, now: () => number): Promise<{ token: string; exp: number }> {
  let sa: ServiceAccount
  try { sa = JSON.parse(env('CONNECTOR_DB_SERVICE_ACCOUNT') || '{}') } catch { sa = {} }
  if (!sa.client_email || !sa.private_key) throw new DbError('unavailable', 'connector database key not configured')
  const t = Math.floor(now() / 1000)
  const input = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: sa.client_email, scope: DB_SCOPE, aud: 'https://oauth2.googleapis.com/token', exp: t + 3600, iat: t,
  }))}`
  const pk = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pk, new TextEncoder().encode(input)))
  const r = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${input}.${b64url(sig)}`,
  })
  const d = await r.json().catch(() => ({}))
  if (!d.access_token) throw new DbError('unavailable', 'could not get a database access token')
  const life = typeof d.expires_in === 'number' && d.expires_in > 0 ? d.expires_in : 3600
  return { token: d.access_token, exp: Math.floor(now() / 1000) + life }
}

async function serviceToken(fetchFn: FetchLike, now: () => number): Promise<string> {
  const t = Math.floor(now() / 1000)
  if (_dbToken && _dbToken.exp - t > DB_TOKEN_MIN_LEFT_S) return _dbToken.token
  if (!_dbTokenInFlight) {
    _dbTokenInFlight = mintDbToken(fetchFn, now)
      .then(x => { _dbToken = x; return x })
      .finally(() => { _dbTokenInFlight = null })
  }
  return (await _dbTokenInFlight).token
}

// ---- configuration -------------------------------------------------------------------------------------

let _config: Config | null = null

function isLoopbackEmulator(u: URL): boolean {
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', 'host.docker.internal'].includes(u.hostname)
}

function config(): Config {
  if (_config) return _config
  const raw = env('FIREBASE_DATABASE_URL')
  if (!raw) throw new DbError('unavailable', 'database URL not configured')
  const u = new URL(raw)
  const fetchFn: FetchLike = (url, init) => fetch(url, init)
  const now = () => Date.now()
  // The local emulator (e2e with `supabase functions serve`) accepts the "owner" token. Only for an http
  // loopback URL, so a misconfigured production URL can never fall back to it.
  const token = isLoopbackEmulator(u) ? () => Promise.resolve('owner') : () => serviceToken(fetchFn, now)
  _config = { dbUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, query: u.search.replace(/^\?/, ''), token, fetch: fetchFn, now }
  return _config
}

// ---- requests ------------------------------------------------------------------------------------------

interface Raw { status: number; etag: string | null; body: unknown }

async function call(override: string, method: string, segs: string[], opts: {
  body?: unknown; ifMatch?: string; wantEtag?: boolean; query?: Record<string, string>
} = {}): Promise<Raw> {
  const c = config()
  const params = new URLSearchParams(c.query)
  params.set('access_token', await c.token())
  params.set('auth_variable_override', override)
  for (const [k, v] of Object.entries(opts.query || {})) params.set(k, v)
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.wantEtag) headers['X-Firebase-ETag'] = 'true'
  if (opts.ifMatch !== undefined) headers['if-match'] = opts.ifMatch
  const url = `${c.dbUrl}/${segs.map(encodeURIComponent).join('/')}.json?${params}`
  let res: Response
  try {
    res = await c.fetch(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  } catch {
    // Never echo the error: it can carry the URL, and the URL carries the token.
    throw new DbError('unavailable', `database ${method} failed: network error`)
  }
  const text = await res.text().catch(() => '')
  let body: unknown = null
  if (text) { try { body = JSON.parse(text) } catch { body = null } }
  if (res.status === 401 || res.status === 403) {
    throw new DbError('denied', 'the database rules refused this')
  }
  if (res.status === 412) return { status: 412, etag: res.headers.get('ETag'), body }
  if (!res.ok) throw new DbError('unavailable', `database ${method} failed (${res.status})`)
  return { status: res.status, etag: res.headers.get('ETag'), body }
}

export interface Db {
  get<T>(path: string, query?: Record<string, string>): Promise<T | null>
  getWithEtag<T>(path: string): Promise<{ value: T | null; etag: string }>
  /** 412 (someone else wrote first) → 'conflict'. */
  put(path: string, value: unknown, ifMatch?: string): Promise<'ok' | 'conflict'>
  /** Multi-path update: keys are paths relative to `path`, each checked like a path. */
  patch(path: string, value: Record<string, unknown>): Promise<void>
  remove(path: string, ifMatch?: string): Promise<'ok' | 'conflict'>
  /** Appends under `path` with a database-generated key; returns the key. */
  push(path: string, value: unknown): Promise<string>
}

function makeDb(override: string, check: (segs: string[]) => void): Db {
  const segsFor = (path: string) => { const s = segmentsOf(path); check(s); return s }
  return {
    async get<T>(path: string, query?: Record<string, string>) {
      return (await call(override, 'GET', segsFor(path), { query })).body as T | null
    },
    async getWithEtag<T>(path: string) {
      const r = await call(override, 'GET', segsFor(path), { wantEtag: true })
      if (!r.etag) throw new DbError('unavailable', 'database sent no ETag')
      return { value: r.body as T | null, etag: r.etag }
    },
    async put(path, value, ifMatch) {
      const r = await call(override, 'PUT', segsFor(path), { body: value, ifMatch })
      return r.status === 412 ? 'conflict' : 'ok'
    },
    async patch(path, value) {
      const base = segsFor(path)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DbError('invalid', 'patch needs an object')
      for (const k of Object.keys(value)) check([...base, ...segmentsOf(k)])
      await call(override, 'PATCH', base, { body: value })
    },
    async remove(path, ifMatch) {
      const r = await call(override, 'DELETE', segsFor(path), { ifMatch })
      return r.status === 412 ? 'conflict' : 'ok'
    },
    async push(path, value) {
      const r = await call(override, 'POST', segsFor(path), { body: value })
      const name = (r.body as { name?: unknown } | null)?.name
      if (!isSafeKey(name)) throw new DbError('unavailable', 'database push returned no key')
      return name
    },
  }
}

/** Acts as this user: the database rules run as them. Throws on an unsafe uid before any request (RS-T2c). */
export function asUser(uid: string): Db {
  if (!isSafeUid(uid)) throw new DbError('invalid', 'not a valid user id')
  return makeDb(JSON.stringify({ uid }), () => {})
}

/** The server's own identity, for connector/… only. Any other path throws before a request (RS-T11e). */
export function asSvc(): Db {
  return makeDb(JSON.stringify({ uid: SVC_UID }), segs => {
    if (segs[0] !== 'connector' || segs.length < 2) throw new DbError('invalid', 'svc may only touch connector/ paths')
  })
}

/**
 * Read-decide-write with an ETag: `decide` gets the current value and returns the new one, or `undefined` to
 * write nothing (its result is returned as `value`). On 412 it re-reads and re-decides, at most `tries` times,
 * then throws DbError('busy') — fail closed.
 */
export async function conditionalUpdate<T, R = T>(db: Db, path: string,
  decide: (current: T | null) => { write?: T | null; result: R }, tries = CONDITIONAL_TRIES): Promise<R> {
  for (let i = 0; i < tries; i++) {
    const { value, etag } = await db.getWithEtag<T>(path)
    const d = decide(value)
    if (d.write === undefined) return d.result
    const r = d.write === null ? await db.remove(path, etag) : await db.put(path, d.write, etag)
    if (r === 'ok') return d.result
    if (i < tries - 1) await new Promise(res => setTimeout(res, Math.floor(Math.random() * 15 * (i + 1))))
  }
  throw new DbError('busy', 'too many concurrent updates; try again')
}

/**
 * Fixed-window counter at connector/rate/<bucket>, record {n, window}: ONE record per bucket whatever the window,
 * so the rate tree never grows past one record per bucket (task 222 A1/A-ada-1: the old <bucket>_<window> keys
 * piled up for callers that never came back). Counts this call and says whether it is within `limit`. Once a
 * bucket is over its limit nothing more is written in that window, so a flood costs reads, not writes.
 * Call it only for a caller whose token has verified (a uid bucket): an anonymous caller is limited in memory
 * by limitAnon and never writes to the database.
 */
export async function rateLimit(bucket: string, limit: number, windowMs: number): Promise<{ ok: boolean; retryAfterS: number }> {
  if (!isSafeKey(bucket)) throw new DbError('invalid', 'bad rate bucket')
  const now = config().now()
  const window = Math.floor(now / windowMs)
  const retryAfterS = Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1000))
  const db = asSvc()
  const n = await conditionalUpdate<{ n: number; window: number }, number>(db, `connector/rate/${bucket}`, cur => {
    const same = !!cur && cur.window === window && typeof cur.n === 'number'
    if (same && cur!.n >= limit) return { result: cur!.n + 1 }
    const next = same ? cur!.n + 1 : 1
    return { write: { n: next, window }, result: next }
  }, RATE_TRIES)
  return { ok: n <= limit, retryAfterS }
}

/** At most this many keys per isolate in limitAnon's memory; stale ones are dropped first. */
export const ANON_MAX_KEYS = 20_000
const _anon = new Map<string, { w: number; n: number }>()

/**
 * Per-isolate, memory-only fixed one-minute window for callers we cannot trust yet (no verified token):
 * `route` + `key` (an IP, or '*' for a whole-route cap). True = within `perMin`. Never touches the database,
 * so a flood of unauthenticated calls costs no writes (task 222 A1/A2). When the table is full of live keys a
 * NEW key is refused for the rest of the minute: a key-rotating flood cannot evict the counters of the callers
 * it is flooding with, and the whole-route cap still bounds the work.
 */
export function limitAnon(route: string, key: string, perMin: number, nowMs: number = Date.now()): boolean {
  const w = Math.floor(nowMs / 60_000)
  const k = `${route}|${key}`
  let r = _anon.get(k)
  if (!r || r.w !== w) {
    if (!r && _anon.size >= ANON_MAX_KEYS) {
      for (const [kk, v] of _anon) if (v.w !== w) _anon.delete(kk)
      if (_anon.size >= ANON_MAX_KEYS) return false
    }
    r = { w, n: 0 }
    _anon.set(k, r)
  }
  r.n++
  return r.n <= perMin
}

/** @internal test seam: forget limitAnon's counters. */
export function __resetAnonForTests(): void { _anon.clear() }

/**
 * The client IP for limitAnon (task 222 A1, staging probe 4 Dec on connector-mcp-staging). Supabase sits behind
 * Cloudflare: cf-connecting-ip is the caller's address and a caller cannot set it (Cloudflare refuses the request,
 * error 1000). X-Forwarded-For arrives as "<client>,<client>, <rotating AWS balancer>": the old right-most choice
 * was the balancer and never stable. XFF is NOT used as a fallback (ada #16736): its first hop is client-written
 * wherever a path skips Cloudflare, so a missing cf-connecting-ip means 'unknown' (one shared bucket; the
 * whole-route cap still holds).
 */
export function clientIp(req: Request): string {
  const ok = (v: string) => /^[0-9a-fA-F:.]{2,45}$/.test(v)
  const cf = (req.headers.get('cf-connecting-ip') || '').trim()
  return ok(cf) ? cf : 'unknown'
}

/** @internal test seam: point at the emulator (or a fake fetch) and forget cached tokens. */
export function __configureForTests(c: Partial<Config> & { dbUrl?: string } | null): void {
  _dbToken = null
  _dbTokenInFlight = null
  if (c === null) { _config = null; return }
  let dbUrl = c.dbUrl || 'http://127.0.0.1:9000'
  let query = c.query ?? ''
  const u = new URL(dbUrl)
  if (!query) query = u.search.replace(/^\?/, '')
  dbUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  _config = {
    dbUrl, query,
    token: c.token || (() => Promise.resolve('owner')),
    fetch: c.fetch || ((url, init) => fetch(url, init)),
    now: c.now || (() => Date.now()),
  }
}

/** @internal test seam: the real token path with an injected fetch (for the mint/cache tests). */
export function __serviceTokenForTests(fetchFn: FetchLike, now: () => number): Promise<string> {
  return serviceToken(fetchFn, now)
}
