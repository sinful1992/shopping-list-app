#!/usr/bin/env node
// Task 220: makes the connector's secrets inside CI, so no person ever sees them (DESIGN §4.4).
//
//   node scripts/connector-keys.mjs jwk                → {"keys":[<new private EC P-256 JWK, kid, alg ES256>]}
//   node scripts/connector-keys.mjs rotate-jwk < old   → new key first (signs), then the old public parts kept
//                                                        for verification until the next rotation
//   node scripts/connector-keys.mjs pepper             → {"keys":[{"id":"p<date>-<rand>","secret":"<32 random bytes b64url>"}]}
//   node scripts/connector-keys.mjs rotate-pepper < old → new pepper first (hashes new tokens), the old one kept
//                                                        (still checks existing tokens) — two slots, DESIGN §4.4
//
// Output goes to stdout only, for the workflow to pipe straight into `supabase secrets set --env-file`.
// Nothing is written to disk and nothing is logged.
import { webcrypto as crypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Buffer } from 'node:buffer';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export async function newSigningJwk(now = Date.now()) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const kid = `k${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${b64url(crypto.getRandomValues(new Uint8Array(4)))}`;
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig' };
}

/** New key first; every old key kept as public only (no `d`), so it verifies but can never sign again. */
export async function rotateJwk(oldJson, now = Date.now(), keepOld = 1) {
  const old = JSON.parse(oldJson);
  if (!old || !Array.isArray(old.keys) || !old.keys.length) throw new Error('old JWK set has no keys');
  const pub = old.keys.slice(0, keepOld).map(({ d: _d, ...k }) => k);
  return { keys: [await newSigningJwk(now), ...pub] };
}

export function newPepper(now = Date.now()) {
  const id = `p${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${b64url(crypto.getRandomValues(new Uint8Array(4)))}`;
  return { id, secret: b64url(crypto.getRandomValues(new Uint8Array(32))) };
}

/** Two slots: the new pepper first, the previous current one second; anything older is dropped. */
export function rotatePepper(oldJson, now = Date.now()) {
  const old = JSON.parse(oldJson);
  if (!old || !Array.isArray(old.keys) || !old.keys.length) throw new Error('old pepper set has no keys');
  return { keys: [newPepper(now), old.keys[0]] };
}

/** The old set comes on stdin, never as an argument (arguments show up in `ps` and shell history). */
async function stdin() {
  let d = '';
  for await (const c of process.stdin) d += c;
  return d;
}

async function main() {
  const [cmd] = process.argv.slice(2);
  let out;
  if (cmd === 'jwk') out = { keys: [await newSigningJwk()] };
  else if (cmd === 'rotate-jwk') out = await rotateJwk(await stdin());
  else if (cmd === 'pepper') out = { keys: [newPepper()] };
  else if (cmd === 'rotate-pepper') out = rotatePepper(await stdin());
  else { console.error('usage: connector-keys.mjs jwk | rotate-jwk < old.json | pepper | rotate-pepper < old.json'); process.exit(2); }
  process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch(() => { console.error('connector-keys failed'); process.exit(1); });
}
