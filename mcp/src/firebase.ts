import { Config } from './config';
import { ToolError } from './errors';

export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const SIGN_IN = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
const REFRESH = 'https://securetoken.googleapis.com/v1/token';
/** Refresh this long before the ID token's stated expiry (it lasts 1 h). */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** RTDB keys may not contain . # $ [ ] / or control characters. */
export function isSafeKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && key.length <= 768 && !/[.#$[\]/\x00-\x1f\x7f]/.test(key);
}

function assertPath(segments: string[]): string {
  for (const s of segments) {
    if (!isSafeKey(s)) throw new ToolError('invalid_input', `not a valid id: ${JSON.stringify(s).slice(0, 80)}`);
  }
  return segments.map(encodeURIComponent).join('/');
}

async function readJson(res: { text(): Promise<string> }): Promise<any> {
  const t = await res.text();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return { error: t.slice(0, 200) };
  }
}

/**
 * Signs in as the bot member with the Firebase Auth REST API and talks to RTDB over REST with its ID token.
 * The database rules decide what this user may read and write; nothing here bypasses them.
 */
export class FirebaseClient {
  private idToken: string | null = null;
  private refreshToken: string | null = null;
  private expiresAt = 0;
  uid: string | null = null;
  private inflight: Promise<void> | null = null;

  constructor(private readonly config: Config, private readonly fetchFn: FetchFn, private readonly now: () => number = Date.now) {}

  private async authCall(url: string, body: string, contentType: string): Promise<any> {
    let res;
    try {
      res = await this.fetchFn(`${url}?key=${encodeURIComponent(this.config.apiKey)}`, {
        method: 'POST', headers: { 'Content-Type': contentType }, body,
      });
    } catch (e) {
      throw new ToolError('firebase_error', `sign-in request failed: ${(e as Error).message}`);
    }
    const json = await readJson(res);
    if (!res.ok) {
      const msg = String(json?.error?.message || json?.error || res.status);
      // Firebase Auth codes like INVALID_LOGIN_CREDENTIALS, USER_DISABLED, TOKEN_EXPIRED: safe to show, no secrets.
      throw new ToolError('not_signed_in', `Firebase sign-in refused: ${msg.slice(0, 120)}`);
    }
    return json;
  }

  private async signIn(): Promise<void> {
    const j = await this.authCall(SIGN_IN, JSON.stringify({
      email: this.config.email, password: this.config.password, returnSecureToken: true,
    }), 'application/json');
    this.setTokens(j.idToken, j.refreshToken, j.expiresIn, j.localId);
  }

  private async refresh(): Promise<void> {
    if (!this.refreshToken) return this.signIn();
    let j;
    try {
      j = await this.authCall(REFRESH,
        `grant_type=refresh_token&refresh_token=${encodeURIComponent(this.refreshToken)}`,
        'application/x-www-form-urlencoded');
    } catch (e) {
      if (e instanceof ToolError && e.code === 'not_signed_in') {
        // Refresh token revoked or expired: one fresh password sign-in.
        this.refreshToken = null;
        return this.signIn();
      }
      throw e;
    }
    // Outside the try: a reply for another user must fail, not fall back to a password sign-in.
    this.setTokens(j.id_token, j.refresh_token, j.expires_in, j.user_id);
  }

  private setTokens(idToken: unknown, refreshToken: unknown, expiresIn: unknown, uid: unknown): void {
    if (typeof idToken !== 'string' || typeof uid !== 'string' || !idToken || !uid) {
      throw new ToolError('not_signed_in', 'Firebase sign-in returned no token');
    }
    if (this.uid && this.uid !== uid) throw new ToolError('not_signed_in', 'signed-in user changed');
    this.idToken = idToken;
    this.refreshToken = typeof refreshToken === 'string' && refreshToken ? refreshToken : this.refreshToken;
    const secs = Number(expiresIn);
    this.expiresAt = this.now() + (Number.isFinite(secs) && secs > 0 ? secs : 3600) * 1000;
    this.uid = uid;
  }

  /** One sign-in/refresh at a time, even when tools run concurrently. */
  private async ensureToken(force = false): Promise<string> {
    if (force || !this.idToken || this.now() >= this.expiresAt - REFRESH_MARGIN_MS) {
      if (!this.inflight) {
        const p = (this.idToken ? this.refresh() : this.signIn()).finally(() => { this.inflight = null; });
        this.inflight = p;
      }
      await this.inflight;
    }
    return this.idToken!;
  }

  async getUid(): Promise<string> {
    await this.ensureToken();
    return this.uid!;
  }

  private async db(method: 'GET' | 'PATCH', segments: string[], body?: unknown, query = ''): Promise<any> {
    const p = assertPath(segments);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.ensureToken(attempt > 0);
      const url = `${this.config.dbUrl}/${p}.json?auth=${encodeURIComponent(token)}${query}`;
      let res;
      try {
        res = await this.fetchFn(url, {
          method,
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) {
        // Never echo the URL: it carries the token.
        throw new ToolError('firebase_error', `database request failed: ${(e as Error).message}`);
      }
      const json = await readJson(res);
      if (res.ok) return json;
      const msg = String(json?.error ?? '');
      if (res.status === 401 && /expired|invalid|could not parse auth token/i.test(msg) && attempt === 0) continue;
      if (res.status === 401 || res.status === 403 || /permission denied/i.test(msg)) {
        throw new ToolError('not_a_member', 'the database rules refused this (is the Claude account still a member of the family?)');
      }
      throw new ToolError('firebase_error', `database ${method} failed (${res.status}): ${msg.slice(0, 160)}`);
    }
    throw new ToolError('firebase_error', 'database auth retry failed');
  }

  get(segments: string[], query = ''): Promise<any> {
    return this.db('GET', segments, undefined, query);
  }

  /** Multi-path update: keys of `value` are paths relative to `segments`. */
  async patch(segments: string[], value: Record<string, unknown>): Promise<any> {
    for (const k of Object.keys(value)) assertPath(k.split('/'));
    return this.db('PATCH', segments, value);
  }
}
