/* global btoa, TextEncoder */
// Consent page logic without the DOM or Firebase (task 220, DESIGN §4.1). connect.js wires it to the page;
// __tests__/as-consent.test.ts tests it. Plain ES module: no build step, served as-is by Firebase Hosting.

export const LIST_SCOPES = ['lists:read', 'lists:write', 'lists:delete'];
export const OFFLINE = 'offline_access';

export const SCOPE_TEXT = {
  'lists:read': "See your family's shopping lists and their items",
  'lists:write': 'Create new lists and add items to lists',
  'lists:delete': 'Delete lists that Claude created. It can never delete lists made in the app',
};

const REQUIRED = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method'];
const PASSED = [...REQUIRED, 'state', 'scope', 'resource'];

/**
 * The authorize request from the page's query string. Each parameter at most once; only the ones the AS takes
 * are passed on. Returns {params} or {error} (shown as a page error: never a redirect).
 */
export function parseAuthorizeQuery(search) {
  const q = new URLSearchParams(search);
  const params = {};
  for (const k of PASSED) {
    const all = q.getAll(k);
    if (all.length > 1) return { error: `The sign-in link has "${k}" twice. Start again from Claude.` };
    if (all.length === 1 && all[0] !== '') params[k] = all[0];
  }
  for (const k of REQUIRED) if (!params[k]) return { error: 'This sign-in link is incomplete. Start again from Claude.' };
  return { params };
}

export function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function newNonce(cryptoObj = globalThis.crypto) {
  return b64url(cryptoObj.getRandomValues(new Uint8Array(32)));
}

export async function sha256b64url(s, cryptoObj = globalThis.crypto) {
  return b64url(new Uint8Array(await cryptoObj.subtle.digest('SHA-256', new TextEncoder().encode(s))));
}

/** /start body: the authorize parameters plus the nonce hash (the nonce itself never leaves the tab). */
export function startBody(params, nonceHash) {
  return { ...params, nonce_hash: nonceHash };
}

/** One tick box per list scope the request asked for: read on, write on if asked, delete never pre-ticked. */
export function scopeBoxes(requested) {
  return LIST_SCOPES.filter(s => requested.includes(s)).map(s => ({
    scope: s, label: SCOPE_TEXT[s], checked: s !== 'lists:delete',
  }));
}

/** What /decision gets: the ticked list scopes, plus offline_access whenever it was asked (it is no tick box). */
export function decisionScopes(requested, ticked) {
  const out = LIST_SCOPES.filter(s => requested.includes(s) && ticked.includes(s));
  if (requested.includes(OFFLINE)) out.push(OFFLINE);
  return out;
}

/**
 * The page only navigates to the redirect the AS returned when its origin and path are exactly the
 * redirect_uri of this request (a second check on top of the AS's own).
 */
export function safeRedirect(returned, requestedRedirect) {
  let r, want;
  try { r = new URL(returned); want = new URL(requestedRedirect); } catch { return null; }
  if (r.protocol !== want.protocol || r.host !== want.host || r.pathname !== want.pathname || r.username || r.password) return null;
  if (!['https:', 'http:'].includes(r.protocol)) return null;
  return r.toString();
}

/** connector-auth's base URL, from our own AS metadata (same origin), so the page has no settings of its own. */
export function authUrlFrom(meta) {
  const t = meta && typeof meta.token_endpoint === 'string' ? meta.token_endpoint : '';
  if (!/^https:\/\/[^/]+\/.+\/token$/.test(t)) return null;
  return t.slice(0, -'/token'.length);
}

/** Plain-language text for an error the AS sent back. */
export function errorText(status, body) {
  const d = body && typeof body.error_description === 'string' ? body.error_description : '';
  const e = body && typeof body.error === 'string' ? body.error : '';
  if (status === 429) return 'Too many tries. Wait a minute and try again.';
  if (e === 'invalid_client') return 'This app is not allowed to connect to your shopping lists.';
  if (d) return d.charAt(0).toUpperCase() + d.slice(1) + '.';
  if (status >= 500) return 'Something went wrong on our side. Try again in a minute.';
  return 'This request could not be completed. Start again from Claude.';
}

/** "127.0.0.1" / "localhost" → the Claude Code warning; anything else shows its host name. */
export function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1';
}
