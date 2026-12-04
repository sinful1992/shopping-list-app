/**
 * Task 220: the consent page's logic (hosting/connect/core.js) and its static files. The page itself is
 * checked in a real browser on staging; these pin what it sends, what it shows ticked, and where it may go.
 */
import { webcrypto, createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as core from '../../../../../hosting/connect/core.js';

const cryptoObj = webcrypto as unknown as Crypto;
const dir = join(__dirname, '../../../../../hosting/connect');
const Q = '?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fclaude-code-client-metadata&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback'
  + '&code_challenge=' + 'a'.repeat(43) + '&code_challenge_method=S256&state=xyz&scope=lists%3Aread+lists%3Awrite+offline_access';

describe('parseAuthorizeQuery', () => {
  it('passes the authorize parameters, drops anything else', () => {
    const r = core.parseAuthorizeQuery(`${Q}&prompt=none&nonce_hash=evil&rid=x`);
    expect(r.params).toEqual({
      response_type: 'code', client_id: 'https://claude.ai/oauth/claude-code-client-metadata', redirect_uri: 'http://127.0.0.1:5000/callback',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 'xyz', scope: 'lists:read lists:write offline_access',
    });
  });

  it('linus #16549: an empty resource or state is omitted, not sent as ""', () => {
    const r = core.parseAuthorizeQuery(`${Q.replace('state=xyz', 'state=')}&resource=`);
    expect(r.params).not.toHaveProperty('resource');
    expect(r.params).not.toHaveProperty('state');
  });

  it('a repeated parameter or a missing required one → an error, never params', () => {
    expect(core.parseAuthorizeQuery(`${Q}&redirect_uri=https%3A%2F%2Fevil.example`)).toEqual({ error: expect.stringContaining('redirect_uri') });
    for (const k of ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method']) {
      const q = Q.split('&').filter(p => !p.replace('?', '').startsWith(`${k}=`)).join('&');
      expect(core.parseAuthorizeQuery(q.startsWith('?') ? q : `?${q}`)).toEqual({ error: expect.any(String) });
    }
    expect(core.parseAuthorizeQuery('')).toEqual({ error: expect.any(String) });
  });
});

describe('nonce', () => {
  it('256-bit random, base64url, never the same twice; its hash is SHA-256 base64url', async () => {
    const a = core.newNonce(cryptoObj), b = core.newNonce(cryptoObj);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(await core.sha256b64url(a, cryptoObj)).toBe(createHash('sha256').update(a).digest('base64url'));
  });

  it('/start gets the hash, never the nonce', () => {
    const body = core.startBody({ client_id: 'c' }, 'HASH');
    expect(body).toEqual({ client_id: 'c', nonce_hash: 'HASH' });
  });
});

describe('scopes', () => {
  it('read and write ticked, delete never pre-ticked, only what was asked', () => {
    expect(core.scopeBoxes(['lists:read', 'lists:write', 'lists:delete', 'offline_access']).map(b => [b.scope, b.checked]))
      .toEqual([['lists:read', true], ['lists:write', true], ['lists:delete', false]]);
    expect(core.scopeBoxes(['lists:read']).map(b => b.scope)).toEqual(['lists:read']);
    expect(core.scopeBoxes(['lists:read']).every(b => b.label.length > 10)).toBe(true);
  });

  it('task 221: the write box says it also edits items (edit_items runs under lists:write)', () => {
    expect(core.scopeBoxes(['lists:write'])[0].label).toBe('Create lists, add items and edit items');
  });

  it('linus #16549: offline_access goes with the decision whenever it was asked', () => {
    expect(core.decisionScopes(['lists:read', 'offline_access'], ['lists:read'])).toEqual(['lists:read', 'offline_access']);
    expect(core.decisionScopes(['lists:read'], ['lists:read'])).toEqual(['lists:read']);
  });

  it('a ticked box that was not asked for is dropped', () => {
    expect(core.decisionScopes(['lists:read', 'lists:write'], ['lists:write', 'lists:delete'])).toEqual(['lists:write']);
  });
});

describe('safeRedirect', () => {
  const R = 'http://127.0.0.1:5000/callback';
  it('only the requested redirect, with its query from the server', () => {
    expect(core.safeRedirect(`${R}?code=c&state=s&iss=i`, R)).toBe(`${R}?code=c&state=s&iss=i`);
    expect(core.safeRedirect('https://claude.ai/api/mcp/auth_callback?code=c', 'https://claude.ai/api/mcp/auth_callback')).toBeTruthy();
  });
  it('anything else → null', () => {
    for (const bad of ['http://127.0.0.1:5001/callback?code=c', 'http://localhost:5000/callback', 'https://127.0.0.1:5000/callback',
      'http://127.0.0.1:5000/other', 'http://u@127.0.0.1:5000/callback', 'javascript:alert(1)', 'not a url', '']) {
      expect([bad, core.safeRedirect(bad, R)]).toEqual([bad, null]);
    }
    expect(core.safeRedirect('javascript:x', 'javascript:x')).toBeNull();
  });
});

describe('settings and errors', () => {
  it('the auth URL comes from our AS metadata token_endpoint', () => {
    expect(core.authUrlFrom({ token_endpoint: 'https://r.supabase.co/functions/v1/connector-auth/token' })).toBe('https://r.supabase.co/functions/v1/connector-auth');
    for (const m of [null, {}, { token_endpoint: 'http://r/x/token' }, { token_endpoint: 'https://r/token/x' }, { token_endpoint: 5 }]) {
      expect(core.authUrlFrom(m)).toBeNull();
    }
  });
  it('error text: never raw codes; descriptions are sentences', () => {
    expect(core.errorText(429, null)).toMatch(/Too many/);
    expect(core.errorText(400, { error: 'invalid_client' })).toMatch(/not allowed/);
    expect(core.errorText(400, { error: 'invalid_request', error_description: 'this sign-in request expired' })).toBe('This sign-in request expired.');
    expect(core.errorText(500, { error: 'server_error' })).toMatch(/our side/);
    expect(core.errorText(400, null)).toMatch(/Start again/);
  });
  it('loopback hosts', () => {
    expect(['localhost', '127.0.0.1', 'claude.ai'].map(core.isLoopbackHost)).toEqual([true, true, false]);
  });
});

describe('static files (CSP: no inline script or style)', () => {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  it('no inline script, no style attribute or element, no event handler attributes, no form action', () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/\sstyle=|<style/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\saction=/i);
  });
  it('every id connect.js looks up exists in the page', () => {
    const js = readFileSync(join(dir, 'connect.js'), 'utf8');
    const ids = new Set([...js.matchAll(/\$\('([a-z-]+)'\)|show\('([a-z-]+)'|'([a-z]+-button)'/g)].map(m => m[1] || m[2] || m[3]));
    for (const m of js.matchAll(/for \(const id of \[([^\]]+)\]/g)) for (const x of m[1].matchAll(/'([a-z-]+)'/g)) ids.add(x[1]);
    expect(ids.size).toBeGreaterThan(15);
    for (const id of ids) expect([id, html.includes(`id="${id}"`)]).toEqual([id, true]);
  });
  it('connect.js never writes HTML strings and never navigates anywhere but the checked target', () => {
    const js = readFileSync(join(dir, 'connect.js'), 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect([...js.matchAll(/location\.(assign|replace|href)/g)].length).toBe(1);
    expect(js).toMatch(/const target = core\.safeRedirect\(r\.json\.redirect, st\.params\.redirect_uri\)/);
    expect(js).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
  });
});
