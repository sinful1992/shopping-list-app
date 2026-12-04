import {
  getDatabase, ref, onValue, query, orderByKey, limitToLast, remove, get,
} from '@react-native-firebase/database';
import { getAuth, getIdToken } from '@react-native-firebase/auth';
import { SUPABASE_URL, FIREBASE_AUTH_DOMAIN } from '@env';
import CrashReporting from './CrashReporting';

/**
 * Settings → Connected apps: the Claude connections (grants) a user made, what each may do, and the activity log.
 *
 * Grants and the log are written only by the connector's server identity; the user may read them and delete them
 * (database.rules.json `connector`). Removing one permission goes through the authorization server
 * (`POST connector-auth/grant-scopes`), which can only take permissions away, never add one.
 */

export const CONNECTOR_SCOPES = ['lists:read', 'lists:write', 'lists:delete'] as const;
export type ConnectorScope = typeof CONNECTOR_SCOPES[number];

export const SCOPE_LABELS: Record<ConnectorScope, string> = {
  'lists:read': "See your family's shopping lists and their items",
  'lists:write': 'Create lists, add items and edit items',
  'lists:delete': 'Delete lists that Claude created',
};

export const ACTIVITY_LIMIT = 50;
const NAME_MAX = 60;

export interface ConnectorGrant {
  gid: string;
  clientName: string;
  scopes: ConnectorScope[];
  createdAt: number | null;
  lastUsedAt: number | null;
}

export interface ActivityEntry {
  id: string;
  at: number | null;
  gid: string;
  clientName: string;
  tool: string;
  listName: string;
  count: number | null;
  result: string;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
// Control characters out of server-written names (a client name comes from the client's own metadata).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;
const text = (v: unknown, max: number): string =>
  (typeof v === 'string' ? v.replace(CONTROL, ' ').trim().slice(0, max) : '');

/** Grants as the screen shows them: known scopes only, in a fixed order; most recently used first. */
export function parseGrants(val: unknown): ConnectorGrant[] {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return [];
  const out: ConnectorGrant[] = [];
  for (const [gid, raw] of Object.entries(val as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const g = raw as Record<string, unknown>;
    const m = g.scopes && typeof g.scopes === 'object' && !Array.isArray(g.scopes)
      ? g.scopes as Record<string, unknown> : {};
    out.push({
      gid,
      clientName: text(g.client_name, NAME_MAX) || 'Unknown app',
      scopes: CONNECTOR_SCOPES.filter(s => m[s] === true),
      createdAt: num(g.created_at),
      lastUsedAt: num(g.last_used_at),
    });
  }
  const recency = (g: ConnectorGrant) => g.lastUsedAt ?? g.createdAt ?? 0;
  return out.sort((a, b) => recency(b) - recency(a) || a.gid.localeCompare(b.gid));
}

/** Activity entries, newest first. Push ids sort by time, so the key breaks ties. */
export function parseActivity(val: unknown): ActivityEntry[] {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return [];
  const out: ActivityEntry[] = [];
  for (const [id, raw] of Object.entries(val as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    out.push({
      id,
      at: num(e.at),
      gid: text(e.gid, 64),
      clientName: text(e.client_name, NAME_MAX) || 'Unknown app',
      tool: text(e.tool, 40),
      listName: text(e.list_name, 100),
      count: num(e.count),
      result: text(e.result, 40) || 'ok',
    });
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

const EVENT_TEXT: Record<string, string> = {
  connect: 'Connected',
  permissions: 'Permissions changed in the app',
  disconnect: 'Disconnected in the app',
  revoke: 'Disconnected from Claude',
  expired: 'Signed out after 30 days without use',
  replaced: 'Removed: too many connections, the oldest one goes',
  code_reuse: 'Blocked: a sign-in code was used twice, connection removed',
  token_reuse: 'Blocked: an old sign-in was reused, connection removed',
};

const RESULT_TEXT: Record<string, string> = {
  insufficient_scope: 'not allowed',
  not_found: 'list not found',
  not_created_by_connector: 'not a list Claude made',
  rate_limited: 'too many requests',
  invalid_input: 'rejected',
};

/** One line for the activity list. Unknown tools and results are shown as they are. */
export function describeActivity(e: ActivityEntry): string {
  const event = EVENT_TEXT[e.tool];
  if (event) return event;
  const list = e.listName ? ` "${e.listName}"` : '';
  const n = e.count ?? 0;
  let what: string;
  switch (e.tool) {
    case 'list_lists': what = 'Looked at your lists'; break;
    case 'get_list': what = `Read list${list}`; break;
    case 'create_list': what = `Created list${list}`; break;
    case 'add_items':
    case 'add_shopping_text': what = `Added ${n} item${n === 1 ? '' : 's'}${list ? ` to${list}` : ''}`; break;
    case 'delete_list': what = `Deleted list${list}`; break;
    case 'edit_items': what = `Edited ${n} item${n === 1 ? '' : 's'}${list ? ` in${list}` : ''}`; break;
    default: what = e.tool || 'Unknown action';
  }
  if (e.result === 'ok' || e.result === 'revoked') return what;
  return `${what} — failed (${RESULT_TEXT[e.result] ?? e.result})`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "3 Dec 2026, 14:05" in local time; "—" when there is no time. */
export function formatWhen(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The scopes left after unticking one. */
export function scopesWithout(current: readonly ConnectorScope[], scope: ConnectorScope): ConnectorScope[] {
  return CONNECTOR_SCOPES.filter(s => s !== scope && current.includes(s));
}

// ---------- authorization server ----------

export type GrantScopesErrorCode =
  'not_found' | 'needs_consent' | 'unauthorized' | 'rate_limited' | 'network' | 'server' | 'not_configured';

export class GrantScopesError extends Error {
  constructor(public code: GrantScopesErrorCode, message: string, public status = 0) {
    super(message);
    this.name = 'GrantScopesError';
  }
}

/** `${SUPABASE_URL}/functions/v1/connector-auth/grant-scopes`, or null when the build has no https Supabase URL. */
export function grantScopesUrl(base: string | undefined = SUPABASE_URL): string | null {
  const b = (base || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^/\s]+$/.test(b) ? `${b}/functions/v1/connector-auth/grant-scopes` : null;
}

/** The consent page's origin, which connector-auth accepts on grant-scopes (CONNECTOR_CONSENT_ORIGINS). */
export function consentOrigin(authDomain: string | undefined = FIREBASE_AUTH_DOMAIN): string | null {
  const d = (authDomain || '').trim();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(d) ? `https://${d}` : null;
}

export interface AuthDeps {
  fetch: typeof fetch;
  /** Firebase ID token of the signed-in user; `force` asks for a fresh one. */
  getToken: (force: boolean) => Promise<string>;
  url: string | null;
  origin: string | null;
  timeoutMs: number;
}

async function currentIdToken(force: boolean): Promise<string> {
  const user = getAuth().currentUser;
  if (!user) throw new GrantScopesError('unauthorized', 'Not signed in');
  return getIdToken(user, force);
}

export function defaultAuthDeps(): AuthDeps {
  return {
    fetch: (...a: Parameters<typeof fetch>) => fetch(...a),
    getToken: currentIdToken,
    url: grantScopesUrl(),
    origin: consentOrigin(),
    timeoutMs: 15_000,
  };
}

async function postOnce(deps: AuthDeps, url: string, origin: string, token: string, body: string): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs);
  try {
    return await deps.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Origin: origin,
      },
      body,
      signal: ctl.signal,
    });
  } catch {
    throw new GrantScopesError('network', 'Could not reach the server. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Leaves the grant with exactly `scopes` (which must be a subset of what it has). An empty list disconnects it on
 * the server: the grant and its refresh record go at once. Resolves with the scopes the server kept.
 */
export async function setGrantScopes(
  gid: string, scopes: readonly ConnectorScope[], deps: AuthDeps = defaultAuthDeps(),
): Promise<ConnectorScope[]> {
  const { url, origin } = deps;
  if (!url || !origin) throw new GrantScopesError('not_configured', 'This build cannot reach the connector server.');
  const body = JSON.stringify({ gid, scopes: CONNECTOR_SCOPES.filter(s => scopes.includes(s)) });
  let res = await postOnce(deps, url, origin, await deps.getToken(false), body);
  if (res.status === 401) res = await postOnce(deps, url, origin, await deps.getToken(true), body);
  if (res.ok) {
    const data = await res.json().catch(() => null) as { scopes?: unknown } | null;
    const kept = Array.isArray(data?.scopes) ? data!.scopes as unknown[] : [];
    return CONNECTOR_SCOPES.filter(s => kept.includes(s));
  }
  const s = res.status;
  if (s === 404) throw new GrantScopesError('not_found', 'This connection no longer exists.', s);
  if (s === 403) {
    const data = await res.json().catch(() => null) as { error?: unknown } | null;
    if (data?.error === 'scope_add_needs_consent') {
      throw new GrantScopesError('needs_consent', 'A permission can only be added by connecting again from Claude.', s);
    }
    throw new GrantScopesError('server', 'The server refused the change.', s);
  }
  if (s === 401) throw new GrantScopesError('unauthorized', 'Please sign in again.', s);
  if (s === 429) throw new GrantScopesError('rate_limited', 'Too many changes. Wait a minute and try again.', s);
  throw new GrantScopesError('server', 'The server could not make the change. Try again later.', s);
}

const grantsPath = (uid: string) => `/connector/grants/${uid}`;

/**
 * Disconnects one grant. Through the server first (it also drops the refresh record at once); when the server
 * can't be reached, deletes the grant directly, which the rules allow and which every token fails on next call.
 */
export async function disconnectGrant(
  uid: string, gid: string, deps: AuthDeps = defaultAuthDeps(),
): Promise<'server' | 'direct'> {
  try {
    await setGrantScopes(gid, [], deps);
    return 'server';
  } catch {
    // Any failure, 404 included, ends in the direct delete: a 404 never proves the grant is gone.
    await remove(ref(getDatabase(), `${grantsPath(uid)}/${gid}`));
    return 'direct';
  }
}

/** Disconnects every grant, then deletes whatever is left under the user's grants. */
export async function disconnectAll(
  uid: string, gids: readonly string[], deps: AuthDeps = defaultAuthDeps(),
): Promise<void> {
  for (const gid of gids) {
    try {
      await disconnectGrant(uid, gid, deps);
    } catch (e) {
      CrashReporting.recordError(e as Error, 'ConnectorGrants disconnectAll grant');
    }
  }
  await remove(ref(getDatabase(), grantsPath(uid)));
}

/**
 * Account deletion: disconnect every grant on the server (drops refresh records), then delete the user's grants,
 * made-list records and activity log. Never throws: a leftover grant fails anyway once the user has no family.
 */
export async function deleteConnectorData(uid: string, deps: AuthDeps = defaultAuthDeps()): Promise<void> {
  const db = getDatabase();
  try {
    const snap = await get(ref(db, grantsPath(uid)));
    // In parallel: a hung server costs one timeout, not one per grant, while the user waits on the deletion.
    await Promise.all(parseGrants(snap.val()).map(g =>
      setGrantScopes(g.gid, [], deps).catch(() => { /* the delete below removes it anyway */ })));
  } catch (e) {
    CrashReporting.recordError(e as Error, 'ConnectorGrants deleteConnectorData read');
  }
  for (const path of [grantsPath(uid), `/connector/made/${uid}`, `/connector/audit/${uid}`]) {
    await remove(ref(db, path)).catch(e =>
      CrashReporting.recordError(e as Error, `ConnectorGrants deleteConnectorData ${path.split('/')[2]}`));
  }
}

// ---------- live reads ----------

export function subscribeGrants(
  uid: string, onData: (grants: ConnectorGrant[]) => void, onError: (e: Error) => void,
): () => void {
  return onValue(ref(getDatabase(), grantsPath(uid)), snap => onData(parseGrants(snap.val())), onError);
}

export function subscribeActivity(
  uid: string, onData: (entries: ActivityEntry[]) => void, onError: (e: Error) => void, limit = ACTIVITY_LIMIT,
): () => void {
  const q = query(ref(getDatabase(), `/connector/audit/${uid}`), orderByKey(), limitToLast(limit));
  return onValue(q, snap => onData(parseActivity(snap.val())), onError);
}

// ---------- untick queue ----------

/**
 * Serialises scope changes per grant and sends only the newest wanted set, so quick unticks are all kept: a second
 * untick while the first is on its way is sent after it, computed from the user's view rather than stale data.
 */
export function createScopeQueue(
  send: (gid: string, scopes: ConnectorScope[]) => Promise<unknown>,
  onError: (gid: string, e: unknown) => void,
) {
  const wanted = new Map<string, ConnectorScope[]>();
  const running = new Set<string>();
  async function run(gid: string) {
    running.add(gid);
    try {
      while (wanted.has(gid)) {
        const scopes = wanted.get(gid)!;
        wanted.delete(gid);
        try {
          await send(gid, scopes);
        } catch (e) {
          onError(gid, e);
          break; // anything asked for behind it waits for the next request, which replaces it
        }
      }
    } finally {
      running.delete(gid);
    }
  }
  return {
    request(gid: string, scopes: ConnectorScope[]): Promise<void> | undefined {
      wanted.set(gid, scopes);
      return running.has(gid) ? undefined : run(gid);
    },
    busy: (gid: string) => running.has(gid),
  };
}
