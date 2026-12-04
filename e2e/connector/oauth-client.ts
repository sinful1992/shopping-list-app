// Task 220: a scripted OAuth 2.1 + MCP client for the connector e2e. It does what claude.ai / Claude Code do:
// 401 discovery → PRM → AS metadata → PKCE S256 → authorize (as the consent page would) → token → MCP calls →
// refresh rotation → revoke. Nothing here trusts the server: every value it gets back is checked.

export type Fetcher = (req: Request) => Promise<Response>

export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function randomToken(n = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(n)))
}

export async function sha256b64url(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))))
}

export async function sha256hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32)
  return { verifier, challenge: await sha256b64url(verifier) }
}

/** `Bearer a="b", c="d"` → {a:'b', c:'d'}; '' when absent. */
export function parseChallenge(h: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!h || !/^Bearer\b/i.test(h)) return out
  for (const m of h.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = m[2]
  return out
}

/** Fills the Hosting placeholders the way `sync-connector.mjs --render-hosting` does, and refuses leftovers. */
export function renderTemplate(text: string, v: { project: string; issuer: string; mcpUrl: string; authUrl: string }): unknown {
  const out = text.replaceAll('__PROJECT__', v.project).replaceAll('__ISSUER__', v.issuer)
    .replaceAll('__MCP_URL__', v.mcpUrl).replaceAll('__AUTH_URL__', v.authUrl)
  if (/__[A-Z_]+__/.test(out)) throw new Error('placeholder left in hosting template')
  return JSON.parse(out)
}

export async function postForm(f: Fetcher, url: string, body: Record<string, string>) {
  const res = await f(new Request(url, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '10.0.0.2' },
    body: new URLSearchParams(body).toString() }))
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try { json = text ? JSON.parse(text) : null } catch { /* keep null */ }
  return { status: res.status, headers: res.headers, json }
}

export async function postJson(f: Fetcher, url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await f(new Request(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.2', ...headers },
    body: JSON.stringify(body) }))
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try { json = text ? JSON.parse(text) : null } catch { /* keep null */ }
  return { status: res.status, headers: res.headers, json }
}

export function mcpClient(f: Fetcher, url: string) {
  let id = 1
  return async (token: string | null, method: string, params?: unknown) => {
    const res = await f(new Request(url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'x-forwarded-for': '10.0.0.2', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) }))
    const text = await res.text()
    // deno-lint-ignore no-explicit-any
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { /* keep null */ }
    return { status: res.status, headers: res.headers, body }
  }
}
