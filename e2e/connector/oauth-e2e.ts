// Task 220: the whole OAuth + MCP flow in the real Deno runtime, against the RTDB emulator with the app's rules.
// Both functions run in-process (ada's createAuthHandler, linus's createHandler); the scripted client in
// oauth-client.ts plays Claude Code and the consent page. Run with ./run-oauth-e2e.sh. Exits 1 on any failed check.
// ID tokens: the Firebase verifier is injected (ada's unit tests cover the real one); this file checks the flow,
// bindings, rotation and revocation across both functions and the database rules.
import { createHandler } from '../../supabase/functions/connector-mcp/_connector/tools/mcp.ts'
import { verifyAccessToken } from '../../supabase/functions/connector-mcp/_connector/tokens.ts'
import { createAuthHandler } from '../../supabase/functions/connector-auth/handler.ts'
import { mcpClient, parseChallenge, pkce, postForm, postJson, randomToken, renderTemplate, sha256b64url, sha256hex } from './oauth-client.ts'

const DB = Deno.env.get('FIREBASE_DATABASE_URL')!
const ISSUER = Deno.env.get('CONNECTOR_ISSUER')!
const MCP_URL = Deno.env.get('CONNECTOR_MCP_URL')!
const AUTH_URL = Deno.env.get('E2E_AUTH_URL')!
const CONSENT_ORIGIN = Deno.env.get('CONNECTOR_CONSENT_ORIGINS')!.split(',')[0]
const CLIENT = 'https://claude.ai/oauth/claude-code-client-metadata'
const REDIRECT = 'http://127.0.0.1:53117/callback'
const u = new URL(DB)
const owner = (path: string, init: RequestInit = {}) =>
  fetch(`${u.origin}/${path}.json${u.search}&access_token=owner`, init).then(r => r.json())

let failures = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail).slice(0, 400)}`)
  if (!ok) failures++
}

// ---- data: user A in family gA, user B in family gB (B's data must never be reachable through A's grant)
const t0 = Date.now()
const list = (id: string, name: string, by: string, g: string) =>
  ({ id, name, createdBy: by, createdAt: t0, familyGroupId: g, status: 'active', syncStatus: 'synced' })
await owner('', { method: 'PUT', body: JSON.stringify({
  users: { uA: { familyGroupId: 'gA' }, uB: { familyGroupId: 'gB' } },
  familyGroups: {
    gA: { name: 'A', createdBy: 'uA', memberIds: { uA: true }, lists: { la: list('la', 'Weekly', 'uA', 'gA') } },
    gB: { name: 'B', createdBy: 'uB', memberIds: { uB: true }, lists: { lb: list('lb', 'Secret', 'uB', 'gB') } },
  },
  connector: { clients: { [await sha256hex(CLIENT)]: { fetched_at: t0, doc: {
    client_id: CLIENT, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' } } } },
}) })

// ---- the two functions, in-process
let clock = Date.now()
const now = () => clock
const idTokens = new Map<string, { uid: string; auth_time: number }>()
const idToken = (uid: string, ageS = 0) => {
  const t = randomToken(); idTokens.set(t, { uid, auth_time: Math.floor(clock / 1000) - ageS }); return t
}
let cimdFetches = 0
const auth = createAuthHandler({
  verifyIdToken: (t: string) => { const v = idTokens.get(t); return v ? Promise.resolve(v) : Promise.reject(new Error('bad id token')) },
  fetchCimd: (_url: string) => { cimdFetches++; return Promise.reject(new Error('e2e: CIMD must come from the cache')) },
  now,
})
const mcp = createHandler({ verify: verifyAccessToken, resourceMetadataUrl: `${ISSUER}/.well-known/oauth-protected-resource`, sweepChance: 0, now })
// Both functions share the test clock: the grace-window step moves it 31 s ahead, and a real-time MCP side would
// then see tokens issued >30 s in the future (passed on slow runs only).
const fetcher = (req: Request) => req.url.startsWith(AUTH_URL) ? auth(req) : mcp(req)
const call = mcpClient(fetcher, MCP_URL)
const origin = { Origin: CONSENT_ORIGIN }

// ---- 1. discovery: 401 → PRM → AS metadata
const first = await call(null, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
const ch = parseChallenge(first.headers.get('www-authenticate'))
check('1a unauthenticated → 401 with resource_metadata', first.status === 401 && ch.resource_metadata === `${ISSUER}/.well-known/oauth-protected-resource`, ch)
const vars = { project: 'e2e', issuer: ISSUER, mcpUrl: MCP_URL, authUrl: AUTH_URL }
// deno-lint-ignore no-explicit-any
const prm = renderTemplate(await Deno.readTextFile('hosting/.well-known/oauth-protected-resource'), vars) as any
check('1b PRM resource = MCP URL, AS = issuer', prm.resource === MCP_URL && prm.authorization_servers?.[0] === ISSUER, prm)
// deno-lint-ignore no-explicit-any
const asm = renderTemplate(await Deno.readTextFile('hosting/.well-known/oauth-authorization-server'), vars) as any
check('1c AS metadata: issuer, S256, no DCR, CIMD', asm.issuer === ISSUER && asm.code_challenge_methods_supported?.join() === 'S256' &&
  !('registration_endpoint' in asm) && asm.client_id_metadata_document_supported === true, asm)
const TOKEN = asm.token_endpoint as string, REVOKE = asm.revocation_endpoint as string
check('1d token/revoke endpoints are on the auth function', TOKEN === `${AUTH_URL}/token` && REVOKE === `${AUTH_URL}/revoke`, { TOKEN, REVOKE })

// ---- 2. authorize (as the consent page) → code
async function authorize(uid: string, opts: { scope?: string; tick?: string[]; state?: string } = {}) {
  const { verifier, challenge } = await pkce()
  const nonce = randomToken(), state = opts.state ?? randomToken(16)
  const start = await postJson(fetcher, `${AUTH_URL}/start`, { response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: 'S256', state, scope: opts.scope ?? 'lists:read lists:write offline_access',
    resource: MCP_URL, nonce_hash: await sha256b64url(nonce) }, origin)
  const rid = start.json?.rid as string
  const dec = await postJson(fetcher, `${AUTH_URL}/decision`, { rid, nonce, approve: true,
    scopes: opts.tick ?? ['lists:read', 'lists:write', 'offline_access'] }, { ...origin, Authorization: `Bearer ${idToken(uid)}` })
  const redirect = new URL(String(dec.json?.redirect ?? 'x:/'))
  return { start, dec, redirect, verifier, state, code: redirect.searchParams.get('code') ?? '' }
}
const a = await authorize('uA')
check('2a /start → rid + client name + loopback', a.start.status === 200 && !!a.start.json?.rid && a.start.json?.client_name === 'Claude Code' && a.start.json?.loopback === true, a.start.json)
check('2b CIMD came from the cache (no fetch)', cimdFetches === 0, cimdFetches)
check('2c /decision → redirect to our loopback with code, state, iss', a.dec.status === 200 && a.redirect.origin + a.redirect.pathname === REDIRECT &&
  !!a.code && a.redirect.searchParams.get('state') === a.state && a.redirect.searchParams.get('iss') === ISSUER, a.dec.json)
const grants = Object.entries(await owner('connector/grants/uA') || {}) as Array<[string, { client_id: string; scopes: Record<string, boolean> }]>
check('2d one grant for A with the ticked scopes, no token material', grants.length === 1 && grants[0][1].client_id === CLIENT &&
  !!grants[0][1].scopes['lists:write'] && !grants[0][1].scopes['lists:delete'] && !JSON.stringify(grants[0][1]).match(/hash|refresh|token/), grants)
const gid = grants[0]?.[0]

// ---- 3. token
const tokReq = (code: string, verifier: string, extra: Record<string, string> = {}) => postForm(fetcher, TOKEN,
  { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: CLIENT, resource: MCP_URL, ...extra })
const wrongVerifier = await tokReq(a.code, (await pkce()).verifier)
check('3a wrong PKCE verifier → invalid_grant', wrongVerifier.status === 400 && wrongVerifier.json?.error === 'invalid_grant', wrongVerifier.json)
// A failed verifier must not have burned or leaked the code into a token; whether it stays usable is ada's design
// choice (AS-T*), so re-authorize for the real exchange.
const b = await authorize('uA')
const tok = await tokReq(b.code, b.verifier)
const access = tok.json?.access_token as string, refresh = tok.json?.refresh_token as string
check('3b token: Bearer, 600 s, refresh token, scope', tok.status === 200 && tok.json?.token_type === 'Bearer' && tok.json?.expires_in === 600 &&
  !!access && !!refresh && /lists:read/.test(String(tok.json?.scope)), tok.json)
check('3c token response is no-store', /no-store/.test(tok.headers.get('cache-control') || ''), tok.headers.get('cache-control'))
const replay = await tokReq(b.code, b.verifier)
check('3d code reuse → invalid_grant', replay.status === 400 && replay.json?.error === 'invalid_grant', replay.json)
const afterReplay = await call(access, 'tools/list')
check('3e code reuse revoked the grant it minted (token now 401)', afterReplay.status === 401, afterReplay.status)

// fresh, clean connection for the tool calls
const c = await authorize('uA')
const tok2 = await tokReq(c.code, c.verifier)
let at = tok2.json?.access_token as string
let rt = tok2.json?.refresh_token as string
const gid2 = (JSON.parse(atob(at.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { gid: string }).gid

// ---- 4. MCP as user A
const init = await call(at, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
check('4a initialize with the token', init.status === 200 && init.body?.result?.protocolVersion === '2025-11-25', init.body)
const tl = await call(at, 'tools/list')
const names = (tl.body?.result?.tools ?? []).map((t: { name: string }) => t.name)
check('4b tools/list has write tools, no delete_list', names.includes('add_items') && !names.includes('delete_list'), names)
const lists = await call(at, 'tools/call', { name: 'list_lists', arguments: {} })
const seen = JSON.stringify(lists.body?.result?.structuredContent ?? {})
check('4c list_lists shows A\'s list only', seen.includes('Weekly') && !seen.includes('Secret'), seen)
const created = await call(at, 'tools/call', { name: 'create_list', arguments: { name: 'E2E list' } })
const lid = created.body?.result?.structuredContent?.list?.id as string
check('4d create_list', created.body?.result?.isError === false && !!lid, created.body)
const added = await call(at, 'tools/call', { name: 'add_items', arguments: { list: lid, items: [{ name: 'Bread' }] } })
check('4e add_items', added.body?.result?.structuredContent?.added === 1, added.body)
const cross = await call(at, 'tools/call', { name: 'get_list', arguments: { list: 'lb' } })
check('4f B\'s list by id is not reachable', cross.body?.result?.isError === true && !JSON.stringify(cross.body).includes('Secret'), cross.body)
const del = await call(at, 'tools/call', { name: 'delete_list', arguments: { list: lid } })
check('4g delete_list without lists:delete → 403 insufficient_scope', del.status === 403 && parseChallenge(del.headers.get('www-authenticate')).error === 'insufficient_scope', del.status)
check('4h the list survives', (await owner(`familyGroups/gA/lists/${lid}/status`)) === 'active')

// ---- 5. refresh rotation
const refreshReq = (token: string) => postForm(fetcher, TOKEN, { grant_type: 'refresh_token', refresh_token: token, client_id: CLIENT, resource: MCP_URL })
const r1 = await refreshReq(rt)
check('5a refresh → new access + rotated refresh', r1.status === 200 && !!r1.json?.access_token && !!r1.json?.refresh_token && r1.json?.refresh_token !== rt, r1.json)
const graceDup = await refreshReq(rt)
check('5b old refresh inside 30 s grace → same successor', graceDup.status === 200 && graceDup.json?.refresh_token === r1.json?.refresh_token, graceDup.json)
const stored = JSON.stringify(await owner(`connector/refresh/${gid2}`))
check('5c stored refresh record holds no raw token', !stored.includes(rt) && !stored.includes(String(r1.json?.refresh_token)), '')
clock += 31_000
const reuse = await refreshReq(rt)
check('5d old refresh after grace → invalid_grant (theft signal)', reuse.status === 400 && reuse.json?.error === 'invalid_grant', reuse.json)
const killed = await refreshReq(String(r1.json?.refresh_token))
check('5e …and the whole grant is revoked: successor fails too', killed.status === 400 && killed.json?.error === 'invalid_grant', killed.json)
check('5f grant gone', (await owner(`connector/grants/uA/${gid2}`)) === null)

// ---- 6. remove one permission from the app (grant-scopes), then Disconnect
const d = await authorize('uA')
const tok3 = await tokReq(d.code, d.verifier)
at = tok3.json?.access_token as string; rt = tok3.json?.refresh_token as string
const gid3 = (JSON.parse(atob(at.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { gid: string }).gid
const gsWiden = await postJson(fetcher, `${AUTH_URL}/grant-scopes`, { gid: gid3, scopes: ['lists:read', 'lists:write', 'lists:delete'] }, { ...origin, Authorization: `Bearer ${idToken('uA')}` })
check('6a grant-scopes cannot add a scope', gsWiden.status >= 400 || !(gsWiden.json?.scopes as string[] | undefined)?.includes('lists:delete'), gsWiden.json)
const gsOther = await postJson(fetcher, `${AUTH_URL}/grant-scopes`, { gid: gid3, scopes: ['lists:read'] }, { ...origin, Authorization: `Bearer ${idToken('uB')}` })
check('6b grant-scopes on someone else\'s grant refused', gsOther.status >= 400, gsOther.status)
const gs = await postJson(fetcher, `${AUTH_URL}/grant-scopes`, { gid: gid3, scopes: ['lists:read'] }, { ...origin, Authorization: `Bearer ${idToken('uA')}` })
check('6c grant-scopes removes lists:write', gs.status === 200, gs.json)
const narrowed = await call(at, 'tools/call', { name: 'add_items', arguments: { list: lid, items: [{ name: 'Jam' }] } })
check('6d the live token is narrowed at once → 403', narrowed.status === 403, narrowed.status)
const stillRead = await call(at, 'tools/call', { name: 'get_list', arguments: { list: lid } })
check('6e reading still works', stillRead.status === 200 && stillRead.body?.result?.isError === false, stillRead.body)
const disc = await fetch(`${u.origin}/connector/grants/uA/${gid3}.json${u.search}&access_token=owner&auth_variable_override=${encodeURIComponent(JSON.stringify({ uid: 'uA' }))}`, { method: 'DELETE' })
check('6f Disconnect as the user (rules allow delete of own grant)', disc.ok, disc.status)
const afterDisc = await call(at, 'tools/list')
check('6g after Disconnect → 401', afterDisc.status === 401, afterDisc.status)
const refAfterDisc = await refreshReq(rt)
check('6h refresh after Disconnect → invalid_grant', refAfterDisc.status === 400 && refAfterDisc.json?.error === 'invalid_grant', refAfterDisc.json)

// ---- 7. RFC 7009 revoke
const e = await authorize('uA')
const tok4 = await tokReq(e.code, e.verifier)
const rev = await postForm(fetcher, REVOKE, { token: String(tok4.json?.refresh_token), token_type_hint: 'refresh_token', client_id: CLIENT })
check('7a revoke → 200', rev.status === 200, rev.status)
check('7b revoked: access token 401', (await call(String(tok4.json?.access_token), 'tools/list')).status === 401)
const revJunk = await postForm(fetcher, REVOKE, { token: 'junk', client_id: CLIENT })
check('7c revoke of junk → 200 too (no oracle)', revJunk.status === 200, revJunk.status)

// ---- 8. audit for A has the tool calls and no item contents
const audit = Object.values(await owner('connector/audit/uA') || {}) as Array<Record<string, unknown>>
check('8a audit has the tool calls', audit.some(x => x.tool === 'create_list') && audit.some(x => x.tool === 'add_items'), audit.length)
check('8b audit holds no item names', !JSON.stringify(audit).includes('Bread'))
check('8c nothing written for B', (await owner('connector/audit/uB')) === null && (await owner('connector/grants/uB')) === null)
void gid

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
Deno.exit(failures ? 1 : 0)
