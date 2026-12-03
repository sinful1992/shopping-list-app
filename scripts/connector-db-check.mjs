// Task 220: checks that the connector's database key works, without printing any secret.
// Reads DB_SA (service account JSON) and DB_URL from the environment; prints only field presence and HTTP codes.
// Exit 0 when a token can be minted and a shallow read of /connector succeeds, 1 otherwise.
import { Buffer } from 'node:buffer'
import { createSign } from 'node:crypto'

const b64url = s => Buffer.from(s).toString('base64url')
function fail(msg) { console.log(`db-check: ${msg}`); process.exit(1) }

let sa
try { sa = JSON.parse(process.env.DB_SA || '') } catch { fail('DB_SA is not valid JSON') }
if (!sa || typeof sa !== 'object') fail('DB_SA is not a JSON object')
for (const k of ['type', 'client_email', 'private_key']) if (!sa[k]) fail(`DB_SA has no ${k}`)
if (sa.type !== 'service_account') fail('DB_SA type is not service_account')
if (!/-----BEGIN PRIVATE KEY-----/.test(sa.private_key)) fail('DB_SA private_key is not a PKCS8 PEM')
const raw = process.env.DB_URL || ''
let u
try { u = new URL(raw) } catch { fail('DB_URL is not a URL') }

const t = Math.floor(Date.now() / 1000)
const input = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
  iss: sa.client_email,
  scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
  aud: 'https://oauth2.googleapis.com/token', exp: t + 600, iat: t,
}))}`
let sig
try { sig = createSign('RSA-SHA256').update(input).sign(sa.private_key).toString('base64url') } catch { fail('private_key does not sign') }

const r = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${input}.${sig}`,
})
const d = await r.json().catch(() => ({}))
if (!d.access_token) fail(`token endpoint HTTP ${r.status} ${typeof d.error === 'string' ? d.error : ''}`)

const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}`
const q = new URLSearchParams(u.search)
q.set('shallow', 'true'); q.set('access_token', d.access_token)
const rr = await fetch(`${base}/connector.json?${q}`)
if (!rr.ok) fail(`database read HTTP ${rr.status}`)
console.log('db-check: token OK, database read OK')
