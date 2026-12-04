/**
 * In-memory stand-in for Firebase Auth REST + RTDB REST, at the fetch level.
 * It models what the client relies on: password sign-in, refresh tokens, ID token expiry, the
 * `?auth=` parameter, orderBy/equalTo on items, multi-path PATCH, and the family-member rule
 * (familyGroups/<g> only when memberIds/<uid> is true; users/<uid> only for that uid).
 */
import { FetchFn } from '../firebase';

export interface FakeOptions {
  users?: Record<string, { password: string; uid: string; disabled?: boolean }>;
  tree?: any;
  now?: () => number;
  tokenTtlSec?: number;
}

export class FakeFirebase {
  tree: any;
  calls: Array<{ method: string; url: string; body?: string }> = [];
  signIns = 0;
  refreshes = 0;
  private tokens = new Map<string, { uid: string; exp: number }>();
  private refreshTokens = new Map<string, string>();
  private n = 0;
  /** Queue of forced responses for the next requests (status, body), consumed in order. */
  forced: Array<{ status: number; body: unknown } | Error> = [];
  /** Same, but only consumed by auth (sign-in/refresh) requests, or only by database requests. */
  forcedAuth: Array<{ status: number; body: unknown } | Error> = [];
  forcedDb: Array<{ status: number; body: unknown } | Error> = [];
  users: NonNullable<FakeOptions['users']>;
  now: () => number;
  ttl: number;

  constructor(opts: FakeOptions = {}) {
    this.users = opts.users ?? { 'bot@example.com': { password: 'pw', uid: 'bot' } };
    this.tree = opts.tree ?? {};
    this.now = opts.now ?? (() => 1_000_000);
    this.ttl = opts.tokenTtlSec ?? 3600;
  }

  revokeRefreshTokens() { this.refreshTokens.clear(); }
  expireAllIdTokens() { for (const t of this.tokens.values()) t.exp = 0; }

  private res(status: number, body: unknown) {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    return Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(text) });
  }

  /** Real servers always send JSON: a string value arrives quoted. */
  private json(status: number, body: unknown) {
    return this.res(status, JSON.stringify(body));
  }

  private issue(uid: string) {
    const id = `id-${uid}-${++this.n}`;
    const rt = `rt-${uid}-${this.n}`;
    this.tokens.set(id, { uid, exp: this.now() + this.ttl * 1000 });
    this.refreshTokens.set(rt, uid);
    return { id, rt };
  }

  private canAccess(uid: string, segs: string[]): boolean {
    if (segs[0] === 'users') return segs.length >= 2 && segs[1] === uid;
    if (segs[0] === 'familyGroups' && segs.length >= 2) {
      if (segs[2] === 'memberIds' || segs[2] === 'subscriptionTier') return false; // bot never writes these here
      return this.tree?.familyGroups?.[segs[1]]?.memberIds?.[uid] === true;
    }
    return false;
  }

  private getAt(segs: string[]) {
    let cur = this.tree;
    for (const s of segs) { if (cur == null || typeof cur !== 'object') return null; cur = cur[s]; }
    return cur === undefined ? null : cur;
  }

  private setAt(segs: string[], value: unknown) {
    let cur = this.tree;
    for (const s of segs.slice(0, -1)) { if (cur[s] == null || typeof cur[s] !== 'object') cur[s] = {}; cur = cur[s]; }
    const last = segs[segs.length - 1];
    if (value === null) delete cur[last]; else cur[last] = JSON.parse(JSON.stringify(value));
  }

  fetch: FetchFn = (url, init = {}) => {
    const method = init.method ?? 'GET';
    this.calls.push({ method, url, body: init.body });
    const isAuth = /googleapis\.com$/.test(new URL(url).host);
    const f = this.forced.shift() ?? (isAuth ? this.forcedAuth : this.forcedDb).shift();
    if (f instanceof Error) return Promise.reject(f);
    if (f) return this.res(f.status, f.body);
    const u = new URL(url);
    if (u.host === 'identitytoolkit.googleapis.com') {
      const b = JSON.parse(init.body ?? '{}');
      const user = this.users[b.email];
      if (!user || user.password !== b.password) return this.res(400, { error: { message: 'INVALID_LOGIN_CREDENTIALS' } });
      if (user.disabled) return this.res(400, { error: { message: 'USER_DISABLED' } });
      this.signIns++;
      const t = this.issue(user.uid);
      return this.res(200, { idToken: t.id, refreshToken: t.rt, expiresIn: String(this.ttl), localId: user.uid });
    }
    if (u.host === 'securetoken.googleapis.com') {
      const p = new URLSearchParams(init.body ?? '');
      const uid = this.refreshTokens.get(p.get('refresh_token') ?? '');
      if (!uid) return this.res(400, { error: { message: 'TOKEN_EXPIRED' } });
      this.refreshes++;
      const t = this.issue(uid);
      return this.res(200, { id_token: t.id, refresh_token: t.rt, expires_in: String(this.ttl), user_id: uid });
    }
    // RTDB
    const token = this.tokens.get(u.searchParams.get('auth') ?? '');
    if (!token) return this.res(401, { error: 'Could not parse auth token.' });
    if (token.exp <= this.now()) return this.res(401, { error: 'Auth token is expired' });
    const segs = decodeURIComponent(u.pathname.replace(/^\//, '').replace(/\.json$/, '')).split('/').filter(Boolean);
    if (!this.canAccess(token.uid, segs)) return this.res(401, { error: 'Permission denied' });
    if (method === 'GET') {
      let v = this.getAt(segs);
      const orderBy = u.searchParams.get('orderBy');
      const equalTo = u.searchParams.get('equalTo');
      if (orderBy && equalTo && v && typeof v === 'object') {
        const key = JSON.parse(orderBy);
        const want = JSON.parse(equalTo);
        v = Object.fromEntries(Object.entries(v).filter(([, x]: any) => x?.[key] === want));
      }
      return this.json(200, v);
    }
    if (method === 'PATCH') {
      const body = JSON.parse(init.body ?? '{}');
      for (const [k, val] of Object.entries(body)) {
        const full = [...segs, ...k.split('/')];
        if (!this.canAccess(token.uid, full)) return this.res(401, { error: 'Permission denied' });
      }
      for (const [k, val] of Object.entries(body)) this.setAt([...segs, ...k.split('/')], val);
      return this.json(200, body);
    }
    return this.res(405, { error: 'method' });
  };
}

export const CONFIG = { apiKey: 'test-key', dbUrl: 'https://fake-rtdb.example', email: 'bot@example.com', password: 'pw' };

export function familyTree() {
  return {
    users: { bot: { familyGroupId: 'G1' }, mum: { familyGroupId: 'G1' }, other: { familyGroupId: 'G2' } },
    familyGroups: {
      G1: {
        name: 'The Family',
        memberIds: { mum: true, bot: true },
        lists: {
          L1: { id: 'L1', name: 'Weekly shop', status: 'active', createdAt: 100, createdBy: 'mum', familyGroupId: 'G1' },
          L2: { id: 'L2', name: 'Old shop', status: 'completed', createdAt: 50, createdBy: 'mum', familyGroupId: 'G1' },
          L3: { id: 'L3', name: 'Gone', status: 'deleted', createdAt: 60, createdBy: 'bot', familyGroupId: 'G1' },
          L4: { id: 'L4', name: 'Archived one', status: 'active', archived: true, createdAt: 70, createdBy: 'mum', familyGroupId: 'G1' },
        },
        items: {
          I1: { id: 'I1', listId: 'L1', name: 'Milk', checked: false, unitQty: 2, sortOrder: 0, createdBy: 'mum', category: 'Dairy' },
          I2: { id: 'I2', listId: 'L1', name: 'Bread', checked: true, sortOrder: 1, createdBy: 'mum' },
          I3: { id: 'I3', listId: 'L2', name: 'Eggs', checked: false, createdBy: 'mum' },
        },
      },
      G2: {
        name: 'Neighbours',
        memberIds: { other: true },
        lists: { X1: { id: 'X1', name: 'Secret', status: 'active', createdAt: 1, createdBy: 'other', familyGroupId: 'G2' } },
        items: {},
      },
    },
  };
}
