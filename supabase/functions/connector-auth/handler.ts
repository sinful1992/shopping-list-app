// connector-auth: the authorization server of the hosted Claude connector (task 220, DESIGN §4, CONTRACT #16537).
//
//   POST /start         consent page → validate the authorize request, store it as a pending request → {rid, …}
//   POST /decision      consent page, Firebase ID token → consume the pending request, new grant, code → {redirect}
//   POST /token         Claude (form) → authorization_code / refresh_token → access + rotated refresh token
//   POST /revoke        Claude (form, RFC 7009) → deletes the grant; always 200
//   POST /grant-scopes  app, Firebase ID token → remove scopes from one of the caller's grants (never add)
//
// Dependencies that reach outside (Firebase ID tokens, CIMD fetch, clock) are injected so the e2e and the unit
// tests run the real code. All storage goes through db.ts as svc:connector, only under connector/.
import { asSvc, clientIp, conditionalUpdate, DbError, isSafeKey, isSafeUid, limitAnon } from './_connector/db.ts'
import type { Db } from './_connector/db.ts'
import { SCOPES, signAccessToken, TokenError, verifyAccessToken } from './_connector/tokens.ts'
import type { Scope } from './_connector/tokens.ts'
import { cenv } from './_connector/env.ts'

export interface IdTokenInfo { uid: string; auth_time: number; email?: string }

export interface AuthDeps {
  /** Verifies a Firebase ID token (signature, project, expiry). Throws when it is not valid. */
  verifyIdToken(idToken: string): Promise<IdTokenInfo>
  /** Fetches a client ID metadata document. Only ever called with an allow-listed URL. */
  fetchCimd(url: string): Promise<unknown>
  now?: () => number
  /** test seams */
  svc?: Db
  /** memory-only limit for callers not verified yet (db.ts limitAnon); never a database write (task 222 A2) */
  anon?: (route: string, key: string, perMin: number) => boolean
  log?: (line: Record<string, unknown>) => void
  /** chance per /start of sweeping expired pending requests and codes (default 0.05) */
  sweepChance?: number
}

export const CLAUDE_CODE_CLIENT = 'https://claude.ai/oauth/claude-code-client-metadata'
export const CLAUDE_AI_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
export const OFFLINE = 'offline_access'
export const PENDING_TTL_MS = 10 * 60_000
export const CODE_TTL_MS = 60_000
/** a used code is kept this long after it expires, so a late replay still revokes its grant */
export const CODE_TOMBSTONE_MS = 10 * 60_000
/** At most this many expired records are deleted per sweep: never a GET of the whole tree (task 222 A2). */
export const SWEEP_BATCH = 200
export const REFRESH_GRACE_MS = 30_000
export const REFRESH_IDLE_MS = 30 * 86_400_000
export const REFRESH_ABSOLUTE_MS = 180 * 86_400_000
export const AUTH_TIME_MAX_S = 600
export const MAX_GRANTS = 5
export const CIMD_FRESH_MS = 3_600_000
export const MAX_BODY = 16 * 1024
export const LIMITS = { ipPerMin: 120, decisionsPerMin: 10, startsPerMin: 10, routePerMin: 3000 }

const BASE_HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Pragma: 'no-cache' }
const CONSENT_ROUTES = new Set(['start', 'decision', 'grant-scopes'])
const ROUTES = new Set(['start', 'decision', 'token', 'revoke', 'grant-scopes'])
const B64U = /^[A-Za-z0-9_-]+$/

// ---------- small helpers ----------

const enc = new TextEncoder()

export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
function randomB64(n: number): string {
  return b64url(crypto.getRandomValues(new Uint8Array(n)))
}
export async function sha256b64url(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))))
}
export async function sha256hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))
  return Array.from(d).map(b => b.toString(16).padStart(2, '0')).join('')
}
/** Length-independent of where the strings differ. */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let x = 0
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return x === 0
}

class OAuthError extends Error {
  constructor(public readonly status: number, public readonly error: string, public readonly description?: string,
              public readonly extra: Record<string, string> = {}) {
    super(error)
  }
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: { ...BASE_HEADERS, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra },
  })
}

async function readCapped(req: Request): Promise<string | null> {
  const len = Number(req.headers.get('content-length') || '0')
  if (len > MAX_BODY) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY) { await reader.cancel().catch(() => {}); return null }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let o = 0
  for (const c of chunks) { all.set(c, o); o += c.byteLength }
  return new TextDecoder().decode(all)
}

function parseJsonBody(text: string): Record<string, unknown> {
  let v: unknown
  try { v = JSON.parse(text) } catch { throw new OAuthError(400, 'invalid_request', 'body is not JSON') }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new OAuthError(400, 'invalid_request', 'body is not an object')
  return v as Record<string, unknown>
}

/** RFC 6749 §3.2: form body, every parameter at most once. */
function parseForm(req: Request, text: string): Record<string, string> {
  const ct = (req.headers.get('content-type') || '').toLowerCase()
  if (!ct.startsWith('application/x-www-form-urlencoded')) throw new OAuthError(400, 'invalid_request', 'form body required')
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(text)) {
    if (Object.prototype.hasOwnProperty.call(out, k)) throw new OAuthError(400, 'invalid_request', `repeated parameter ${k.slice(0, 30)}`)
    out[k] = v
  }
  return out
}

/** A refused client_id for the log: scheme, host and path only (no userinfo, query or fragment), at most 120 chars. */
export function clientIdForLog(v: unknown): string {
  if (typeof v !== 'string') return '(not a string)'
  try {
    const u = new URL(v)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '(not a web URL)'
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/[^\x21-\x7e]/g, '?').slice(0, 120)
  } catch {
    return '(not a URL)'
  }
}

function str(v: unknown, name: string, max: number, re?: RegExp): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max || (re && !re.test(v))) {
    throw new OAuthError(400, 'invalid_request', `bad ${name}`)
  }
  return v
}

/** Requested scope → unique list of known scopes; at least one lists:* scope. Missing → lists:read. */
export function parseRequestScope(scope: unknown): string[] {
  if (scope === undefined || scope === null || scope === '') return ['lists:read']
  if (typeof scope !== 'string' || scope.length > 200) throw new OAuthError(400, 'invalid_scope', 'bad scope')
  const known: string[] = [...SCOPES, OFFLINE]
  const out: string[] = []
  for (const p of scope.split(' ').filter(Boolean)) {
    if (!known.includes(p)) throw new OAuthError(400, 'invalid_scope', 'unknown scope')
    if (!out.includes(p)) out.push(p)
  }
  if (!out.some(s => (SCOPES as readonly string[]).includes(s))) throw new OAuthError(400, 'invalid_scope', 'no list scope')
  return out
}

const listScopes = (scopes: readonly string[]): Scope[] => SCOPES.filter(s => scopes.includes(s))

// ---------- settings ----------

interface Pepper { id: string; key: CryptoKey }
let _pepperFor: string | null = null
let _peppers: Promise<Pepper[]> | null = null

async function loadPeppers(raw: string): Promise<Pepper[]> {
  const bad = (why: string) => new TokenError('server_error', `pepper: ${why}`)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw bad('not JSON') }
  const keys = (parsed as { keys?: unknown })?.keys
  if (!Array.isArray(keys) || keys.length === 0) throw bad('no keys')
  const out: Pepper[] = []
  for (const k of keys as Array<Record<string, unknown>>) {
    if (!k || typeof k !== 'object' || !isSafeKey(k.id) || (k.id as string).length > 64) throw bad('bad id')
    if (out.some(p => p.id === k.id)) throw bad('repeated id')
    if (typeof k.secret !== 'string' || !B64U.test(k.secret)) throw bad('bad secret')
    const secret = b64urlToBytes(k.secret)
    if (secret.length < 32) throw bad('secret shorter than 32 bytes')
    out.push({ id: k.id as string, key: await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) })
  }
  return out
}

function peppers(): Promise<Pepper[]> {
  const raw = cenv('TOKEN_PEPPER')
  if (!raw) return Promise.reject(new TokenError('server_error', 'pepper not set'))
  if (raw !== _pepperFor || !_peppers) {
    _pepperFor = raw
    _peppers = loadPeppers(raw)
    _peppers.catch(() => { if (_pepperFor === raw) { _pepperFor = null; _peppers = null } })
  }
  return _peppers
}

async function hmac(key: CryptoKey, label: string, value: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${label}\u0000${value}`))))
}

function settings() {
  const issuer = cenv('ISSUER'), mcpUrl = cenv('MCP_URL')
  const origins = cenv('CONSENT_ORIGINS').split(',').map(s => s.trim()).filter(Boolean)
  let clients: string[] = []
  try {
    const c = JSON.parse(cenv('CLIENTS') || '[]')
    if (Array.isArray(c)) clients = c.filter((x): x is string => typeof x === 'string' && x.startsWith('https://'))
  } catch { clients = [] }
  if (!/^https:\/\/[^/]+$/.test(issuer) || !mcpUrl.startsWith('https://') || origins.length === 0) {
    throw new TokenError('server_error', 'connector settings incomplete')
  }
  return { issuer, mcpUrl, origins, clients }
}

// ---------- records ----------

interface Cimd { client_id: string; client_name?: unknown; redirect_uris: string[] }
interface Pending {
  client_id: string; client_name: string; redirect_uri: string; code_challenge: string
  scope: string; state?: string; nonce_hash: string; exp: number
}
interface CodeRec {
  uid: string; gid: string; client_id: string; redirect_uri: string; code_challenge: string
  scope: string; offline: boolean; exp: number; used?: boolean
}
interface GrantRec { client_id?: unknown; client_name?: unknown; scopes?: unknown; created_at?: unknown; last_used_at?: unknown }
interface RefreshRec {
  uid: string; client_id: string; scope: string; pepper_id: string; hash: string
  created_at: number; last_used_at: number
  prev_pepper_id?: string; prev_hash?: string; rotated_at?: number
}

function validCimd(doc: unknown, url: string): Cimd | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
  const d = doc as Record<string, unknown>
  if (d.client_id !== url) return null
  if (!Array.isArray(d.redirect_uris) || d.redirect_uris.length === 0 || d.redirect_uris.length > 20 ||
      !d.redirect_uris.every(r => typeof r === 'string' && r.length <= 500)) return null
  return d as unknown as Cimd
}

function displayName(doc: Cimd, url: string): string {
  const n = typeof doc.client_name === 'string' ? doc.client_name.replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 60) : ''
  return n || new URL(url).hostname
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1']

/**
 * The redirect_uri must be in the client's CIMD document AND our allow-list (AS-T6b, T7a). Claude Code: http
 * loopback /callback, any port, the document's entry compared without its port. Everyone else: claude.ai's
 * callback, exact string. The URL must already be in normal form, so `..`, userinfo and case tricks fail.
 */
export function checkRedirect(clientId: string, doc: Cimd, redirect: string): { loopback: boolean; host: string } | null {
  let u: URL
  try { u = new URL(redirect) } catch { return null }
  if (u.username || u.password || u.search || u.hash) return null
  if (clientId === CLAUDE_CODE_CLIENT) {
    if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(u.hostname) || u.pathname !== '/callback') return null
    if (redirect !== `${u.protocol}//${u.host}${u.pathname}`) return null
    const portless = `http://${u.hostname}/callback`
    const listed = doc.redirect_uris.some(r => {
      try { const x = new URL(r); return `${x.protocol}//${x.hostname}${x.pathname}` === portless && !x.search && !x.hash && !x.username } catch { return false }
    })
    return listed ? { loopback: true, host: u.hostname } : null
  }
  if (redirect !== CLAUDE_AI_REDIRECT || !doc.redirect_uris.includes(redirect)) return null
  return { loopback: false, host: u.hostname }
}

// ---------- the handler ----------

export function createAuthHandler(deps: AuthDeps): (req: Request) => Promise<Response> {
  const now = deps.now ?? Date.now
  const anon = deps.anon ?? ((route: string, key: string, perMin: number) => limitAnon(route, key, perMin, now()))
  const log = deps.log ?? ((l: Record<string, unknown>) => console.log(JSON.stringify(l)))
  const sweepChance = deps.sweepChance ?? 0.05
  const db = () => deps.svc ?? asSvc()

  async function client(url: string, allowed: string[]): Promise<Cimd> {
    if (!allowed.includes(url)) {
      // A client_id is a public URL; logging it (no query, capped) is how a new client's id is learned (linus #16585).
      log({ at: now(), route: 'start', refused_client: clientIdForLog(url) })
      throw new OAuthError(400, 'invalid_client', 'this app is not allowed to connect')
    }
    const path = `connector/clients/${await sha256hex(url)}`
    const cached = await db().get<{ doc?: unknown; fetched_at?: unknown }>(path)
    const cachedDoc = cached ? validCimd(cached.doc, url) : null
    if (cachedDoc && typeof cached!.fetched_at === 'number' && now() - (cached!.fetched_at as number) < CIMD_FRESH_MS) return cachedDoc
    let fresh: Cimd | null = null
    try { fresh = validCimd(await deps.fetchCimd(url), url) } catch { fresh = null }
    if (fresh) {
      await db().put(path, { doc: { client_id: fresh.client_id, client_name: displayName(fresh, url), redirect_uris: fresh.redirect_uris }, fetched_at: now() })
      return fresh
    }
    if (cachedDoc) return cachedDoc // the client's metadata host is down: the last good copy still holds
    throw new OAuthError(400, 'invalid_client', 'client metadata could not be read')
  }

  /**
   * The user's activity log (CONTRACT Interface B): what the AS did to a connection. Never fails the request,
   * and holds no token, code, IP or item contents.
   */
  async function audit(uid: string, gid: string, clientName: unknown, event: string, result: string): Promise<void> {
    try {
      await db().push(`connector/audit/${uid}`, { at: now(), gid, client_name: String(clientName ?? '').slice(0, 60), tool: event, result })
    } catch { /* the log must not turn a done revoke into a reported failure */ }
  }

  /** Deletes the grant and its refresh record. With `event`, the user's activity log says why. */
  async function revokeGrant(uid: string, gid: string, event?: string): Promise<void> {
    if (!isSafeUid(uid) || !isSafeKey(gid)) return
    const g = event ? await db().get<GrantRec>(`connector/grants/${uid}/${gid}`) : null
    await db().remove(`connector/grants/${uid}/${gid}`)
    await db().remove(`connector/refresh/${gid}`)
    if (event) await audit(uid, gid, g?.client_name, event, 'revoked')
  }

  async function sweep(): Promise<void> {
    const t = now()
    for (const [path, grace] of [['connector/pending', 0], ['connector/codes', CODE_TOMBSTONE_MS]] as const) {
      // Only expired records, oldest first, capped: indexed on exp (database.rules.json). Missing exp sorts first.
      const all = await db().get<Record<string, { exp?: unknown }>>(path,
        { orderBy: '"exp"', endAt: String(t - grace), limitToFirst: String(SWEEP_BATCH) })
      if (!all || typeof all !== 'object') continue
      const dead: Record<string, null> = {}
      for (const [k, v] of Object.entries(all)) {
        if (!v || typeof v.exp !== 'number' || v.exp + grace < t) dead[k] = null
      }
      if (Object.keys(dead).length) await db().patch(path, dead)
    }
  }

  async function idUser(req: Request, checkAuthTime: boolean): Promise<IdTokenInfo> {
    const m = /^Bearer ([A-Za-z0-9\-_.]+)$/.exec(req.headers.get('authorization') || '')
    if (!m) throw new OAuthError(401, 'login_required', 'sign in first')
    let info: IdTokenInfo
    try { info = await deps.verifyIdToken(m[1]) } catch { throw new OAuthError(401, 'invalid_token', 'sign in again') }
    if (!info || !isSafeUid(info.uid)) throw new OAuthError(401, 'invalid_token', 'sign in again')
    if (checkAuthTime && !(typeof info.auth_time === 'number' && now() / 1000 - info.auth_time <= AUTH_TIME_MAX_S)) {
      throw new OAuthError(401, 'login_required', 'sign in again to confirm it is you')
    }
    return info
  }

  // ---- /start ----
  async function start(body: Record<string, unknown>) {
    const s = settings()
    if (body.response_type !== 'code') throw new OAuthError(400, 'unsupported_response_type', 'response_type must be code')
    const clientId = str(body.client_id, 'client_id', 500)
    const doc = await client(clientId, s.clients)
    const redirect = str(body.redirect_uri, 'redirect_uri', 500)
    const r = checkRedirect(clientId, doc, redirect)
    if (!r) throw new OAuthError(400, 'invalid_request', 'redirect_uri is not allowed for this app')
    if (body.code_challenge_method !== 'S256') throw new OAuthError(400, 'invalid_request', 'PKCE S256 required')
    const challenge = str(body.code_challenge, 'code_challenge', 43, /^[A-Za-z0-9_-]{43}$/)
    const scopes = parseRequestScope(body.scope)
    if (body.resource !== undefined && body.resource !== s.mcpUrl) throw new OAuthError(400, 'invalid_target', 'unknown resource')
    const state = body.state === undefined ? undefined : str(body.state, 'state', 1024)
    const nonceHash = str(body.nonce_hash, 'nonce_hash', 43, /^[A-Za-z0-9_-]{43}$/)
    const rid = randomB64(32)
    const pending: Pending = {
      client_id: clientId, client_name: displayName(doc, clientId), redirect_uri: redirect, code_challenge: challenge,
      scope: scopes.join(' '), nonce_hash: nonceHash, exp: now() + PENDING_TTL_MS, ...(state === undefined ? {} : { state }),
    }
    await db().put(`connector/pending/${await sha256b64url(rid)}`, pending)
    if (Math.random() < sweepChance) await sweep().catch(() => {})
    return json(200, { rid, client_name: pending.client_name, redirect_host: r.host, loopback: r.loopback, scopes })
  }

  // ---- /decision ----
  async function decision(req: Request, body: Record<string, unknown>) {
    const s = settings()
    const user = await idUser(req, true)
    const rid = str(body.rid, 'rid', 64, B64U)
    const nonce = str(body.nonce, 'nonce', 128, B64U)
    if (typeof body.approve !== 'boolean') throw new OAuthError(400, 'invalid_request', 'bad approve')
    let ticked: string[] = []
    if (body.approve) {
      if (!Array.isArray(body.scopes) || body.scopes.length > 4 || !body.scopes.every(x => typeof x === 'string')) {
        throw new OAuthError(400, 'invalid_scope', 'bad scopes')
      }
      ticked = [...new Set(body.scopes as string[])]
    }
    const nonceHash = await sha256b64url(nonce)
    const path = `connector/pending/${await sha256b64url(rid)}`
    const t = now()
    type R = { ok: true; p: Pending } | { ok: false; status: number; error: string; why: string }
    const res = await conditionalUpdate<Pending, R>(db(), path, cur => {
      if (!cur || typeof cur !== 'object') return { result: { ok: false, status: 400, error: 'invalid_request', why: 'this sign-in request is unknown or used; start again from Claude' } }
      if (typeof cur.exp !== 'number' || cur.exp < t) return { write: null, result: { ok: false, status: 400, error: 'invalid_request', why: 'this sign-in request expired; start again from Claude' } }
      // Wrong browser (a forwarded or guessed rid): refuse without consuming, so the real tab can still finish.
      if (!safeEqual(cur.nonce_hash, nonceHash)) return { result: { ok: false, status: 400, error: 'invalid_request', why: 'this sign-in request belongs to another browser tab' } }
      if (body.approve) {
        const asked = String(cur.scope).split(' ')
        if (!ticked.every(x => asked.includes(x)) || listScopes(ticked).length === 0) {
          return { result: { ok: false, status: 400, error: 'invalid_scope', why: 'tick at least one permission that was asked for' } }
        }
      }
      return { write: null, result: { ok: true, p: cur } }
    })
    if (!res.ok) throw new OAuthError(res.status, res.error, res.why)
    const p = res.p
    const target = new URL(p.redirect_uri)
    if (!body.approve) {
      target.searchParams.set('error', 'access_denied')
    } else {
      const gid = await newGrant(user.uid, p, listScopes(ticked))
      await audit(user.uid, gid, p.client_name, 'connect', 'ok')
      const code = randomB64(32)
      const rec: CodeRec = {
        uid: user.uid, gid, client_id: p.client_id, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge,
        scope: listScopes(ticked).join(' '), offline: ticked.includes(OFFLINE), exp: now() + CODE_TTL_MS,
      }
      await db().put(`connector/codes/${await sha256b64url(code)}`, rec)
      target.searchParams.set('code', code)
    }
    if (p.state !== undefined) target.searchParams.set('state', p.state)
    target.searchParams.set('iss', s.issuer)
    return json(200, { redirect: target.toString() })
  }

  /** One grant per consent; a 6th revokes the oldest (AS-T21a/b). Display fields and scopes only. */
  async function newGrant(uid: string, p: Pending, scopes: Scope[]): Promise<string> {
    const existing = await db().get<Record<string, GrantRec>>(`connector/grants/${uid}`)
    if (existing && typeof existing === 'object') {
      const byAge = Object.entries(existing)
        .sort((a, b) => (Number(a[1]?.created_at) || 0) - (Number(b[1]?.created_at) || 0))
      for (const [old] of byAge.slice(0, Math.max(0, byAge.length - (MAX_GRANTS - 1)))) await revokeGrant(uid, old, 'replaced')
    }
    const gid = randomB64(16)
    await db().put(`connector/grants/${uid}/${gid}`, {
      client_id: p.client_id, client_name: p.client_name,
      scopes: Object.fromEntries(scopes.map(x => [x, true])), created_at: now(),
    })
    return gid
  }

  async function issue(uid: string, gid: string, clientId: string, scope: string, refresh: string | null) {
    const access = await signAccessToken({ sub: uid, client_id: clientId, gid, scope }, now())
    return json(200, {
      access_token: access, token_type: 'Bearer', expires_in: 600, scope,
      ...(refresh ? { refresh_token: refresh } : {}),
    })
  }

  async function grantScopes(uid: string, gid: string, clientId: string): Promise<Scope[] | null> {
    const g = await db().get<GrantRec>(`connector/grants/${uid}/${gid}`)
    if (!g || typeof g !== 'object' || g.client_id !== clientId) return null
    const m = g.scopes && typeof g.scopes === 'object' ? g.scopes as Record<string, unknown> : {}
    return SCOPES.filter(x => m[x] === true)
  }

  async function newRefresh(gid: string, pep: Pepper) {
    const token = `${gid}.${randomB64(32)}`
    return { token, hash: await hmac(pep.key, 'hash', token) }
  }

  // ---- /token: authorization_code ----
  async function codeGrant(f: Record<string, string>) {
    const s = settings()
    const code = str(f.code, 'code', 64, B64U)
    const verifier = f.code_verifier
    const t = now()
    type R = { kind: 'missing' } | { kind: 'replay' | 'expired' | 'ok'; rec: CodeRec }
    const r = await conditionalUpdate<CodeRec, R>(db(), `connector/codes/${await sha256b64url(code)}`, cur => {
      if (!cur || typeof cur !== 'object') return { result: { kind: 'missing' } }
      if (cur.used) return { result: { kind: 'replay', rec: cur } }
      if (typeof cur.exp !== 'number' || cur.exp < t) return { write: { ...cur, used: true }, result: { kind: 'expired', rec: cur } }
      return { write: { ...cur, used: true }, result: { kind: 'ok', rec: cur } }
    })
    const bad = (why: string) => new OAuthError(400, 'invalid_grant', why)
    if (r.kind === 'missing') throw bad('unknown code')
    const rec = r.rec
    // A second use, an expired code or any broken binding kills the grant the code made (AS-T5c): it never got a token.
    if (r.kind !== 'ok') { await revokeGrant(rec.uid, rec.gid, r.kind === 'replay' ? 'code_reuse' : undefined); throw bad(r.kind === 'replay' ? 'code already used' : 'code expired') }
    const okVerifier = typeof verifier === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) &&
      safeEqual(await sha256b64url(verifier), rec.code_challenge)
    if (!okVerifier || f.client_id !== rec.client_id || f.redirect_uri !== rec.redirect_uri ||
        (f.resource !== undefined && f.resource !== s.mcpUrl)) {
      await revokeGrant(rec.uid, rec.gid)
      throw bad('code does not match this request')
    }
    const scopes = await grantScopes(rec.uid, rec.gid, rec.client_id)
    const scope = scopes ? rec.scope.split(' ').filter(x => (scopes as string[]).includes(x)).join(' ') : ''
    if (!scope) { await revokeGrant(rec.uid, rec.gid); throw bad('the connection was removed') }
    let refresh: string | null = null
    if (rec.offline) {
      const pep = (await peppers())[0]
      const n = await newRefresh(rec.gid, pep)
      const rr: RefreshRec = { uid: rec.uid, client_id: rec.client_id, scope: rec.scope, pepper_id: pep.id, hash: n.hash, created_at: t, last_used_at: t }
      await db().put(`connector/refresh/${rec.gid}`, rr)
      refresh = n.token
    }
    return issue(rec.uid, rec.gid, rec.client_id, scope, refresh)
  }

  // ---- /token: refresh_token ----
  async function refreshGrant(f: Record<string, string>) {
    const s = settings()
    const token = f.refresh_token
    const m = typeof token === 'string' ? /^([A-Za-z0-9_-]{16,64})\.[A-Za-z0-9_-]{43}$/.exec(token) : null
    const bad = (why: string) => new OAuthError(400, 'invalid_grant', why)
    if (!m) throw bad('unknown refresh token')
    if (typeof f.client_id !== 'string' || !f.client_id) throw new OAuthError(400, 'invalid_request', 'client_id required')
    if (f.resource !== undefined && f.resource !== s.mcpUrl) throw new OAuthError(400, 'invalid_target', 'unknown resource')
    const gid = m[1]
    const peps = await peppers()
    // Everything the decision needs is computed first: conditionalUpdate's decide is synchronous.
    const hashOf: Record<string, string> = {}
    const successorOf: Record<string, string> = {}
    const successorHashOf: Record<string, string> = {}
    for (const p of peps) {
      hashOf[p.id] = await hmac(p.key, 'hash', token)
      // The successor is derived, not stored: inside the grace window the same old token yields the same
      // successor again, and at rest the database never holds anything that is a usable token.
      successorOf[p.id] = `${gid}.${await hmac(p.key, 'next', token)}`
      successorHashOf[p.id] = await hmac(p.key, 'hash', successorOf[p.id])
    }
    const first = peps[0]
    const t = now()
    type R = { kind: 'bad' } | { kind: 'missing' } | { kind: 'expired'; rec: RefreshRec } | { kind: 'theft'; rec: RefreshRec }
      | { kind: 'ok'; rec: RefreshRec; token: string }
    const r = await conditionalUpdate<RefreshRec, R>(db(), `connector/refresh/${gid}`, cur => {
      if (!cur || typeof cur !== 'object') return { result: { kind: 'missing' } }
      if (cur.client_id !== f.client_id) return { result: { kind: 'bad' } }
      if (cur.pepper_id in hashOf && safeEqual(hashOf[cur.pepper_id], cur.hash)) {
        if (t - cur.last_used_at > REFRESH_IDLE_MS || t - cur.created_at > REFRESH_ABSOLUTE_MS) {
          return { write: null, result: { kind: 'expired', rec: cur } }
        }
        const next: RefreshRec = {
          uid: cur.uid, client_id: cur.client_id, scope: cur.scope, created_at: cur.created_at, last_used_at: t,
          pepper_id: first.id, hash: successorHashOf[first.id],
          prev_pepper_id: cur.pepper_id, prev_hash: cur.hash, rotated_at: t,
        }
        return { write: next, result: { kind: 'ok', rec: cur, token: successorOf[first.id] } }
      }
      if (typeof cur.prev_pepper_id === 'string' && cur.prev_pepper_id in hashOf && safeEqual(hashOf[cur.prev_pepper_id], cur.prev_hash)) {
        const within = typeof cur.rotated_at === 'number' && t - cur.rotated_at <= REFRESH_GRACE_MS
        if (within && cur.pepper_id in successorHashOf && safeEqual(successorHashOf[cur.pepper_id], cur.hash)) {
          return { result: { kind: 'ok', rec: cur, token: successorOf[cur.pepper_id] } }
        }
        if (within) return { result: { kind: 'bad' } } // the successor was itself rotated already: just refuse
        return { write: null, result: { kind: 'theft', rec: cur } }
      }
      return { result: { kind: 'bad' } }
    })
    if (r.kind === 'bad' || r.kind === 'missing') throw bad('unknown refresh token')
    if (r.kind === 'expired' || r.kind === 'theft') {
      await revokeGrant(r.rec.uid, gid, r.kind === 'theft' ? 'token_reuse' : 'expired')
      throw bad(r.kind === 'theft' ? 'refresh token already used' : 'refresh token expired; connect again')
    }
    const scopes = await grantScopes(r.rec.uid, gid, r.rec.client_id)
    if (!scopes) { await db().remove(`connector/refresh/${gid}`); throw bad('the connection was removed') }
    const scope = r.rec.scope.split(' ').filter(x => (scopes as string[]).includes(x)).join(' ')
    if (!scope) throw bad('no permissions left on this connection')
    return issue(r.rec.uid, gid, r.rec.client_id, scope, r.token)
  }

  // ---- /revoke (RFC 7009): 200 whatever happens to the token ----
  async function revoke(f: Record<string, string>) {
    const token = f.token
    if (typeof token !== 'string' || !token) throw new OAuthError(400, 'invalid_request', 'token required')
    const m = /^([A-Za-z0-9_-]{16,64})\.[A-Za-z0-9_-]{43}$/.exec(token)
    if (m) {
      const gid = m[1]
      const rec = await db().get<RefreshRec>(`connector/refresh/${gid}`)
      if (rec && typeof rec === 'object' && (f.client_id === undefined || f.client_id === rec.client_id)) {
        for (const p of await peppers()) {
          const h = await hmac(p.key, 'hash', token)
          if ((p.id === rec.pepper_id && safeEqual(h, rec.hash)) || (p.id === rec.prev_pepper_id && safeEqual(h, rec.prev_hash))) {
            await revokeGrant(rec.uid, gid, 'revoke')
            break
          }
        }
      }
    } else if (token.split('.').length === 3) {
      try {
        const c = await verifyAccessToken(token, now())
        if (f.client_id === undefined || f.client_id === c.client_id) {
          const g = await db().get<GrantRec>(`connector/grants/${c.sub}/${c.gid}`)
          if (g && g.client_id === c.client_id) await revokeGrant(c.sub, c.gid, 'revoke')
        }
      } catch (e) {
        if (e instanceof TokenError && e.code === 'server_error') throw e
      }
    }
    return json(200, {})
  }

  // ---- /grant-scopes: remove-only, own grant only (AS-T15c) ----
  async function changeScopes(req: Request, body: Record<string, unknown>) {
    const user = await idUser(req, false)
    const gid = str(body.gid, 'gid', 64, B64U)
    if (!Array.isArray(body.scopes) || body.scopes.length > 3 ||
        !body.scopes.every(x => typeof x === 'string' && (SCOPES as readonly string[]).includes(x))) {
      throw new OAuthError(400, 'invalid_scope', 'bad scopes')
    }
    const want = SCOPES.filter(x => (body.scopes as string[]).includes(x))
    type R = { ok: true; name: unknown } | { ok: false; status: number; error: string }
    // Unticking everything is a Disconnect: the grant and its refresh record go, nothing lingers for 30 days.
    const r = await conditionalUpdate<GrantRec, R>(db(), `connector/grants/${user.uid}/${gid}`, cur => {
      if (!cur || typeof cur !== 'object') return { result: { ok: false, status: 404, error: 'not_found' } }
      const m = cur.scopes && typeof cur.scopes === 'object' ? cur.scopes as Record<string, unknown> : {}
      if (!want.every(x => m[x] === true)) return { result: { ok: false, status: 403, error: 'scope_add_needs_consent' } }
      return { write: want.length ? { ...cur, scopes: Object.fromEntries(want.map(x => [x, true])) } : null, result: { ok: true, name: cur.client_name } }
    })
    if (!r.ok) throw new OAuthError(r.status, r.error, r.status === 403 ? 'a permission can only be added by connecting again from Claude' : 'no such connection')
    if (!want.length) {
      await db().remove(`connector/refresh/${gid}`)
      await audit(user.uid, gid, r.name, 'disconnect', 'ok')
    } else {
      await audit(user.uid, gid, r.name, 'permissions', 'ok')
    }
    return json(200, { scopes: want })
  }

  // ---- routing ----
  return async (req: Request): Promise<Response> => {
    let route = ''
    let cors: Record<string, string> = {}
    try {
      route = new URL(req.url).pathname.replace(/\/+$/, '').split('/').pop() || ''
      if (!ROUTES.has(route)) return json(404, { error: 'not_found' })
      const consent = CONSENT_ROUTES.has(route)
      if (consent) {
        const origin = req.headers.get('origin') || ''
        if (!settings().origins.includes(origin)) return json(403, { error: 'forbidden_origin' })
        cors = {
          'Access-Control-Allow-Origin': origin, Vary: 'Origin',
          'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
        }
        if (req.method === 'OPTIONS') return json(204, undefined, cors)
      }
      if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST', ...cors })

      // Every route is reachable before any sign-in, so the limits live in memory: a flood costs no database
      // write (task 222 A2). The whole-route cap bounds the work even when the client IP cannot be trusted.
      const ip = clientIp(req)
      const busy = () => json(429, { error: 'rate_limited' }, { 'Retry-After': String(60 - Math.floor((now() % 60_000) / 1000)), ...cors })
      if (!anon('auth', '*', LIMITS.routePerMin) || !anon('auth-ip', ip, LIMITS.ipPerMin)) return busy()
      if (route === 'decision' && !anon('auth-dec', ip, LIMITS.decisionsPerMin)) return busy()
      // /start writes a pending record; a real user calls it once per connect (linus #16731).
      if (route === 'start' && !anon('auth-start', ip, LIMITS.startsPerMin)) return busy()

      const text = await readCapped(req)
      if (text === null) return json(413, { error: 'payload_too_large' }, cors)

      let res: Response
      switch (route) {
        case 'start': res = await start(parseJsonBody(text)); break
        case 'decision': res = await decision(req, parseJsonBody(text)); break
        case 'grant-scopes': res = await changeScopes(req, parseJsonBody(text)); break
        case 'revoke': res = await revoke(parseForm(req, text)); break
        default: {
          const f = parseForm(req, text)
          if (f.grant_type === 'authorization_code') res = await codeGrant(f)
          else if (f.grant_type === 'refresh_token') res = await refreshGrant(f)
          else throw new OAuthError(400, 'unsupported_grant_type', 'grant_type not supported')
        }
      }
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v)
      log({ at: now(), route, status: res.status })
      return res
    } catch (e) {
      if (e instanceof OAuthError) {
        log({ at: now(), route, status: e.status, error: e.error })
        return json(e.status, { error: e.error, ...(e.description ? { error_description: e.description } : {}) }, { ...e.extra, ...cors })
      }
      const kind = e instanceof DbError ? `db_${e.code}` : (e as { code?: string })?.code === 'server_error' ? 'server_error' : 'internal'
      log({ at: now(), route, error: kind })
      if (e instanceof DbError && (e.code === 'busy' || e.code === 'unavailable')) {
        return json(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '2', ...cors })
      }
      return json(500, { error: 'server_error' }, cors)
    }
  }
}
