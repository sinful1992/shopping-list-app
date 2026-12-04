#!/usr/bin/env node
// Task 220, DESIGN §4.3 / RUNBOOK.md: emergency revoking of Claude connector access, by an admin.
//
//   node scripts/connector-admin.mjs revoke-user <uid> [--yes]   every grant of one user + their refresh tokens
//   node scripts/connector-admin.mjs revoke-all [--yes]          every grant, refresh token, pending request, code
//
// Without --yes it only prints what it would delete (counts, no tokens). Acts with the svc identity
// (auth_variable_override {"uid":"svc:connector"}), so the rules limit it to connector/.
// Needs FIREBASE_DATABASE_URL and either CONNECTOR_DB_SERVICE_ACCOUNT_FILE (path to the narrow key JSON) or an
// http://127.0.0.1 emulator URL (which accepts the "owner" token).
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Buffer } from 'node:buffer';

const SVC = JSON.stringify({ uid: 'svc:connector' });
const SAFE = /^[A-Za-z0-9_\-:@]{1,128}$/;

async function accessToken(env) {
  const u = new URL(env.FIREBASE_DATABASE_URL);
  if (u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname)) return 'owner';
  const sa = JSON.parse(readFileSync(env.CONNECTOR_DB_SERVICE_ACCOUNT_FILE || '', 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
  })}`;
  const sig = createSign('RSA-SHA256').update(input).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${input}.${sig}`,
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('could not get a database token');
  return d.access_token;
}

export function client(env, token) {
  const u = new URL(env.FIREBASE_DATABASE_URL);
  const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  const url = (path, extra = {}) => {
    const p = new URLSearchParams(u.search);
    p.set('access_token', token);
    p.set('auth_variable_override', SVC);
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    if (path !== 'connector' && !path.startsWith('connector/')) throw new Error('svc may only touch connector/');
    return `${base}/${path.split('/').map(encodeURIComponent).join('/')}.json?${p}`;
  };
  const req = async (method, path, body, extra) => {
    const r = await fetch(url(path, extra), { method, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(`database ${method} ${path.split('/').slice(0, 2).join('/')} failed (${r.status})`);
    return r.json();
  };
  return {
    keys: async (path) => Object.keys((await req('GET', path, undefined, { shallow: 'true' })) || {}),
    get: (path) => req('GET', path),
    patch: (path, v) => req('PATCH', path, v),
    remove: (path) => req('DELETE', path),
    push: (path, v) => req('POST', path, v),
  };
}

/** Plan + run. Returns the counts; deletes only when `yes`. */
export async function revokeUser(db, uid, { yes = false, now = Date.now() } = {}) {
  if (!SAFE.test(uid) || uid.startsWith('svc:')) throw new Error('not a valid uid');
  const gids = await db.keys(`connector/grants/${uid}`);
  if (yes && gids.length) {
    // Refresh tokens first: a grant without its refresh record is harmless, the other way round is not.
    const patch = {};
    for (const g of gids) patch[`refresh/${g}`] = null;
    await db.patch('connector', patch);
    await db.remove(`connector/grants/${uid}`);
    await db.push(`connector/audit/${uid}`, { at: now, gid: null, client_name: 'admin', tool: 'revoke', list_id: null, list_name: null, count: gids.length, result: 'revoked_by_admin' });
  }
  return { grants: gids.length };
}

export async function revokeAll(db, { yes = false } = {}) {
  const counts = {};
  const users = await db.keys('connector/grants');
  let grants = 0;
  for (const u of users) grants += (await db.keys(`connector/grants/${u}`)).length;
  counts.users = users.length;
  counts.grants = grants;
  for (const k of ['refresh', 'pending', 'codes']) counts[k] = (await db.keys(`connector/${k}`)).length;
  if (yes) {
    // One multi-path write: all four go at once.
    await db.patch('connector', { refresh: null, pending: null, codes: null, grants: null });
  }
  return counts;
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  const yes = process.argv.includes('--yes');
  if (!process.env.FIREBASE_DATABASE_URL) { console.error('FIREBASE_DATABASE_URL not set'); process.exit(2); }
  const db = client(process.env, await accessToken(process.env));
  let out;
  if (cmd === 'revoke-user' && arg && arg !== '--yes') out = await revokeUser(db, arg, { yes });
  else if (cmd === 'revoke-all') out = await revokeAll(db, { yes });
  else { console.error('usage: connector-admin.mjs revoke-user <uid> [--yes] | revoke-all [--yes]'); process.exit(2); }
  console.log(`${yes ? 'revoked' : 'would revoke (dry run, add --yes)'}: ${JSON.stringify(out)}`);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((e) => { console.error(String(e.message || e).replace(/access_token=[^&\s]+/g, 'access_token=[redacted]')); process.exit(1); });
}
