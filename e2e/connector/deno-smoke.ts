// Task 220: the connector's resource server in the real Deno runtime, against the RTDB emulator, with real
// access tokens from ada's tokens.ts. Run with ./run-deno-smoke.sh (docker: denoland/deno + the emulator).
// Exits 1 on the first failed check.
import { createHandler } from '../../supabase/functions/connector-mcp/_connector/tools/mcp.ts'
import { signAccessToken, verifyAccessToken } from '../../supabase/functions/connector-mcp/_connector/tokens.ts'

const DB = Deno.env.get('FIREBASE_DATABASE_URL')!
const u = new URL(DB)
const owner = (path: string, init: RequestInit = {}) =>
  fetch(`${u.origin}/${path}.json${u.search}&access_token=owner`, init).then(r => r.json())

let failures = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail).slice(0, 300)}`)
  if (!ok) failures++
}

const t0 = Date.now()
await owner('', { method: 'PUT', body: JSON.stringify({
  users: { uA: { familyGroupId: 'gA' } },
  familyGroups: { gA: { name: 'A', createdBy: 'uA', memberIds: { uA: true }, lists: {
    la: { id: 'la', name: 'Weekly', createdBy: 'uA', createdAt: t0, familyGroupId: 'gA', status: 'active', syncStatus: 'synced' } } } },
  connector: { grants: { uA: { g1: { client_id: 'https://claude.ai/oauth/claude-code-client-metadata', client_name: 'Claude Code',
    scopes: { 'lists:read': true, 'lists:write': true }, created_at: t0 } } } },
}) })

const handle = createHandler({ verify: verifyAccessToken, resourceMetadataUrl: 'https://issuer.test/.well-known/oauth-protected-resource', sweepChance: 0 })
const token = await signAccessToken({ sub: 'uA', client_id: 'https://claude.ai/oauth/claude-code-client-metadata', gid: 'g1', scope: 'lists:read lists:write lists:delete' })
let id = 1
const post = async (method: string, params?: unknown, tok: string | null = token) => {
  const res = await handle(new Request('http://x/', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.1', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) }))
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
}

const noTok = await post('tools/list', undefined, null)
check('no token → 401 + resource_metadata', noTok.status === 401 && /resource_metadata="https:\/\/issuer\.test/.test(noTok.headers.get('www-authenticate') || ''), noTok)
const bad = await post('tools/list', undefined, token.slice(0, -2) + 'AA')
check('tampered signature → 401 invalid_token', bad.status === 401 && /invalid_token/.test(bad.headers.get('www-authenticate') || ''), bad.status)
const init = await post('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })
check('initialize', init.body?.result?.protocolVersion === '2025-11-25', init.body)
const list = await post('tools/list')
const names = list.body?.result?.tools?.map((t: { name: string }) => t.name)
check('tools/list = token ∩ grant (no delete_list)', JSON.stringify(names) === JSON.stringify(['list_lists', 'get_list', 'create_list', 'add_items', 'add_shopping_text']), names)
check('no-store on every response', [noTok, bad, init, list].every(r => r.headers.get('cache-control') === 'private, no-store'))
const created = await post('tools/call', { name: 'create_list', arguments: { name: 'Smoke test' } })
const lid = created.body?.result?.structuredContent?.list?.id
check('create_list as the user passes the app rules', created.body?.result?.isError === false && !!lid, created.body)
const added = await post('tools/call', { name: 'add_items', arguments: { list: lid, items: [{ name: 'Milk', unit: '1L', quantity: 2, category: 'Dairy' }] } })
check('add_items passes the app rules', added.body?.result?.structuredContent?.added === 1, added.body)
const got = await post('tools/call', { name: 'get_list', arguments: { list: 'Smoke test' } })
check('get_list reads it back', got.body?.result?.structuredContent?.items?.[0]?.name === 'Milk', got.body)
const del = await post('tools/call', { name: 'delete_list', arguments: { list: lid } })
check('delete_list outside the grant → 403 insufficient_scope', del.status === 403 && /insufficient_scope/.test(del.headers.get('www-authenticate') || ''), del.status)
check('the list survives', (await owner(`familyGroups/gA/lists/${lid}/status`)) === 'active')
const audit = Object.values(await owner('connector/audit/uA') || {}) as Array<{ tool: string; result: string }>
check('audit has one entry per call', audit.map(a => `${a.tool}:${a.result}`).join() === 'create_list:ok,add_items:ok,get_list:ok,delete_list:insufficient_scope', audit)
check('last_used_at set', typeof (await owner('connector/grants/uA/g1/last_used_at')) === 'number')
await owner('connector/grants/uA/g1', { method: 'DELETE' })
const after = await post('tools/call', { name: 'list_lists', arguments: {} })
check('Disconnect (grant deleted) → next call 401', after.status === 401, after.status)
console.log(failures ? `${failures} FAILED` : 'ALL PASS')
Deno.exit(failures ? 1 : 0)
