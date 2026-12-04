/**
 * Task 220, CONTRACT Interface A: access tokens (AS-T19a + the token half of RS-T3a/b).
 * Every way a token can be wrong must end in TokenError('invalid_token'); every broken
 * config of ours in TokenError('server_error').
 */
import { webcrypto, createHmac } from 'crypto';

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

const ISS = 'https://shop-test.web.app';
const MCP = 'https://ref.supabase.co/functions/v1/connector-mcp';
const ENV: Record<string, string> = { CONNECTOR_ISSUER: ISS, CONNECTOR_MCP_URL: MCP };
(globalThis as any).Deno = { env: { get: (n: string) => ENV[n] } };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const T = require('../tokens') as typeof import('../tokens');

const subtle = (globalThis as any).crypto.subtle as SubtleCrypto;
const NOW = 1_800_000_000_000; // ms
const BASE = { sub: 'uidA1', client_id: 'https://claude.ai/oauth/claude-code-client-metadata', gid: 'g1', scope: 'lists:read lists:write' };

async function newKey(kid: string) {
  const kp = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await subtle.exportKey('jwk', kp.privateKey)) as any;
  return { kid, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid }, priv: kp.privateKey };
}
const pub = (k: any) => { const { d: _d, ...rest } = k.jwk; return rest; };
const setKeys = (...ks: any[]) => { ENV.CONNECTOR_SIGNING_JWK = JSON.stringify({ keys: ks }); };

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const part = (o: unknown) => b64u(Buffer.from(JSON.stringify(o)));

/** Build a token by hand, signed (ES256) with any key, with any header and claims. */
async function forge(priv: CryptoKey, header: object, body: object): Promise<string> {
  const input = `${part(header)}.${part(body)}`;
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, Buffer.from(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}
function claims(over: Record<string, unknown> = {}) {
  const iat = Math.floor(NOW / 1000);
  return { iss: ISS, aud: MCP, ...BASE, iat, exp: iat + 600, jti: 'j1', ...over };
}

async function rejects(p: Promise<unknown>, code = 'invalid_token') {
  await expect(p).rejects.toMatchObject({ name: 'TokenError', code });
}

let A: any, B: any;
beforeAll(async () => { A = await newKey('k-a'); B = await newKey('k-b'); });
beforeEach(() => setKeys(A.jwk));

describe('sign + verify', () => {
  it('round-trips every claim, header is ES256 at+jwt with the first kid, life 600 s', async () => {
    const t = await T.signAccessToken(BASE, NOW);
    const [h] = t.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', typ: 'at+jwt', kid: 'k-a' });
    const c = await T.verifyAccessToken(t, NOW);
    expect(c).toMatchObject({ iss: ISS, aud: MCP, ...BASE, iat: NOW / 1000, exp: NOW / 1000 + 600 });
    expect(c.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('every token gets a fresh jti', async () => {
    const a = await T.verifyAccessToken(await T.signAccessToken(BASE, NOW), NOW);
    const b = await T.verifyAccessToken(await T.signAccessToken(BASE, NOW), NOW);
    expect(a.jti).not.toBe(b.jti);
  });

  it('accepts all three scopes, in any order', async () => {
    const scope = 'lists:delete lists:read lists:write';
    expect((await T.verifyAccessToken(await T.signAccessToken({ ...BASE, scope }, NOW), NOW)).scope).toBe(scope);
  });
});

describe('expiry and clock skew (RS-T3a)', () => {
  it('valid up to exp + 30 s, rejected at exp + 31 s', async () => {
    const t = await T.signAccessToken(BASE, NOW);
    await expect(T.verifyAccessToken(t, NOW + 630_000)).resolves.toBeTruthy();
    await rejects(T.verifyAccessToken(t, NOW + 631_000));
  });
  it('a token issued more than 30 s in the future is refused', async () => {
    const t = await T.signAccessToken(BASE, NOW + 31_000);
    await rejects(T.verifyAccessToken(t, NOW));
    await expect(T.verifyAccessToken(await T.signAccessToken(BASE, NOW + 30_000), NOW)).resolves.toBeTruthy();
  });
  it('a correctly signed token with a longer life than 600 s is refused', async () => {
    await rejects(T.verifyAccessToken(await forge(A.priv, { alg: 'ES256', typ: 'at+jwt', kid: 'k-a' }, claims({ exp: NOW / 1000 + 86400 })), NOW));
  });
  it.each([['iat', '1800000000'], ['exp', 1.5], ['iat', null]])('non-integer %s is refused', async (k, v) => {
    await rejects(T.verifyAccessToken(await forge(A.priv, { alg: 'ES256', typ: 'at+jwt', kid: 'k-a' }, claims({ [k]: v })), NOW));
  });
});

describe('algorithm and key attacks (RS-T3b)', () => {
  it('alg:none with an empty signature', async () => {
    const t = `${part({ alg: 'none', typ: 'at+jwt', kid: 'k-a' })}.${part(claims())}.`;
    await rejects(T.verifyAccessToken(t, NOW));
  });
  it('HS256 signed with the public key as the HMAC secret', async () => {
    for (const secret of [JSON.stringify(pub(A)), pub(A).x]) {
      const input = `${part({ alg: 'HS256', typ: 'at+jwt', kid: 'k-a' })}.${part(claims())}`;
      const sig = createHmac('sha256', secret).update(input).digest('base64url');
      await rejects(T.verifyAccessToken(`${input}.${sig}`, NOW));
    }
  });
  it('ES256 header but an HMAC-sized signature', async () => {
    const input = `${part({ alg: 'ES256', typ: 'at+jwt', kid: 'k-a' })}.${part(claims())}`;
    await rejects(T.verifyAccessToken(`${input}.${createHmac('sha256', 'x').update(input).digest('base64url')}`, NOW));
  });
  it('unknown kid, missing kid, kid of another type', async () => {
    const C = await newKey('k-c');
    await rejects(T.verifyAccessToken(await forge(C.priv, { alg: 'ES256', typ: 'at+jwt', kid: 'k-c' }, claims()), NOW));
    await rejects(T.verifyAccessToken(await forge(A.priv, { alg: 'ES256', typ: 'at+jwt' }, claims()), NOW));
    await rejects(T.verifyAccessToken(await forge(A.priv, { alg: 'ES256', typ: 'at+jwt', kid: ['k-a'] }, claims()), NOW));
  });
  it('right kid, but signed by another key', async () => {
    await rejects(T.verifyAccessToken(await forge(B.priv, { alg: 'ES256', typ: 'at+jwt', kid: 'k-a' }, claims()), NOW));
  });
  it.each([
    ['typ JWT', { alg: 'ES256', typ: 'JWT', kid: 'k-a' }],
    ['no typ', { alg: 'ES256', kid: 'k-a' }],
    ['embedded jwk', { alg: 'ES256', typ: 'at+jwt', kid: 'k-a', jwk: {} }],
    ['jku', { alg: 'ES256', typ: 'at+jwt', kid: 'k-a', jku: 'https://evil.example/jwks' }],
    ['crit', { alg: 'ES256', typ: 'at+jwt', kid: 'k-a', crit: ['exp'] }],
    ['ES384', { alg: 'ES384', typ: 'at+jwt', kid: 'k-a' }],
  ])('header %s is refused even when correctly signed', async (_n, header) => {
    await rejects(T.verifyAccessToken(await forge(A.priv, header, claims()), NOW));
  });
  it('a widened scope in the payload breaks the signature', async () => {
    const [h, , s] = (await T.signAccessToken(BASE, NOW)).split('.');
    await rejects(T.verifyAccessToken(`${h}.${part(claims({ scope: 'lists:read lists:write lists:delete' }))}.${s}`, NOW));
  });
  it('a flipped signature byte is refused', async () => {
    const t = await T.signAccessToken(BASE, NOW);
    const sig = Buffer.from(t.split('.')[2], 'base64url'); sig[10] ^= 1;
    await rejects(T.verifyAccessToken(`${t.split('.').slice(0, 2).join('.')}.${b64u(sig)}`, NOW));
  });
});

describe('claims (RS-T3b)', () => {
  const hdr = { alg: 'ES256', typ: 'at+jwt', kid: 'k-a' };
  it.each([
    ['wrong iss', { iss: 'https://evil.web.app' }],
    ['wrong aud', { aud: 'https://ref.supabase.co/functions/v1/connector-auth' }],
    ['aud as an array holding the MCP url', { aud: [MCP] }],
    ['sub with a slash', { sub: 'a/b' }],
    ['sub empty', { sub: '' }],
    ['gid with a dot', { gid: 'g.1' }],
    ['gid missing', { gid: undefined }],
    ['client_id empty', { client_id: '' }],
    ['client_id huge', { client_id: 'x'.repeat(2049) }],
    ['scope offline_access', { scope: 'lists:read offline_access' }],
    ['scope repeated', { scope: 'lists:read lists:read' }],
    ['scope empty', { scope: '' }],
    ['scope double space', { scope: 'lists:read  lists:write' }],
    ['scope as array', { scope: ['lists:read'] }],
    ['jti missing', { jti: undefined }],
  ])('%s', async (_n, over) => {
    await rejects(T.verifyAccessToken(await forge(A.priv, hdr, claims(over)), NOW));
  });
});

describe('malformed input', () => {
  it.each([
    ['empty', ''], ['two parts', 'a.b'], ['four parts', 'a.b.c.d'], ['not base64', '%%.%%.%%'],
    ['header not JSON', `${b64u(Buffer.from('nope'))}.${part(claims())}.AAAA`],
    ['header JSON array', `${part(['ES256'])}.${part(claims())}.AAAA`],
    ['header JSON null', `${part(null)}.${part(claims())}.AAAA`],
    ['huge', 'a'.repeat(5000)],
    ['bad utf-8 in header', `${b64u(Buffer.from([0xff, 0xfe]))}.${part(claims())}.AAAA`],
  ])('%s', async (_n, t) => {
    await rejects(T.verifyAccessToken(t as string, NOW));
  });
  it('non-string input', async () => {
    await rejects(T.verifyAccessToken(undefined as unknown as string, NOW));
    await rejects(T.verifyAccessToken({} as unknown as string, NOW));
  });
  it('payload not JSON, correctly signed', async () => {
    const input = `${part({ alg: 'ES256', typ: 'at+jwt', kid: 'k-a' })}.${b64u(Buffer.from('{'))}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, A.priv, Buffer.from(input));
    await rejects(T.verifyAccessToken(`${input}.${b64u(new Uint8Array(sig))}`, NOW));
  });
  it('error messages never carry the token', async () => {
    const t = await T.signAccessToken(BASE, NOW);
    const e = await T.verifyAccessToken(t, NOW + 10_000_000).catch(x => x);
    expect(String(e.message)).not.toContain(t.split('.')[1]);
    expect(String(e.message)).not.toContain('eyJ');
  });
});

describe('key rotation (AS-T19a)', () => {
  it('during overlap: the new key signs, a token from the old key still verifies', async () => {
    const old = await T.signAccessToken(BASE, NOW);
    setKeys(B.jwk, A.jwk);
    const fresh = await T.signAccessToken(BASE, NOW);
    expect(JSON.parse(Buffer.from(fresh.split('.')[0], 'base64url').toString()).kid).toBe('k-b');
    await expect(T.verifyAccessToken(old, NOW)).resolves.toBeTruthy();
    await expect(T.verifyAccessToken(fresh, NOW)).resolves.toBeTruthy();
  });
  it('the retired key can stay public-only during the overlap', async () => {
    const old = await T.signAccessToken(BASE, NOW);
    setKeys(B.jwk, pub(A));
    await expect(T.verifyAccessToken(old, NOW)).resolves.toBeTruthy();
  });
  it('after the old key is removed, its tokens fail', async () => {
    const old = await T.signAccessToken(BASE, NOW);
    setKeys(B.jwk);
    await rejects(T.verifyAccessToken(old, NOW));
  });
});

describe('broken config fails closed with server_error', () => {
  it.each([
    ['unset', undefined],
    ['not JSON', '{'],
    ['no keys', '{"keys":[]}'],
    ['bare key, not a set', 'KEY'],
  ])('CONNECTOR_SIGNING_JWK %s', async (_n, v) => {
    if (v === 'KEY') ENV.CONNECTOR_SIGNING_JWK = JSON.stringify(A.jwk);
    else if (v === undefined) delete ENV.CONNECTOR_SIGNING_JWK;
    else ENV.CONNECTOR_SIGNING_JWK = v;
    await rejects(T.signAccessToken(BASE, NOW), 'server_error');
    await rejects(T.verifyAccessToken('a.b.c', NOW), 'server_error');
  });
  it('first key without its private part cannot sign', async () => {
    setKeys(pub(A), B.jwk);
    await rejects(T.signAccessToken(BASE, NOW), 'server_error');
  });
  it('repeated kid', async () => {
    setKeys(A.jwk, { ...B.jwk, kid: 'k-a' });
    await rejects(T.signAccessToken(BASE, NOW), 'server_error');
  });
  it.each([
    ['RSA key', { kty: 'RSA', n: 'x', e: 'AQAB', kid: 'r' }],
    ['P-384 curve', { kty: 'EC', crv: 'P-384', x: 'x', y: 'y', d: 'd', kid: 'p' }],
    ['no kid', { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' }],
    ['garbage x', { kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA', d: 'AAAA', kid: 'g' }],
  ])('%s', async (_n, k) => {
    setKeys(k);
    await rejects(T.signAccessToken(BASE, NOW), 'server_error');
  });
  it('recovers once the secret is fixed', async () => {
    ENV.CONNECTOR_SIGNING_JWK = '{';
    await rejects(T.signAccessToken(BASE, NOW), 'server_error');
    setKeys(A.jwk);
    await expect(T.signAccessToken(BASE, NOW)).resolves.toMatch(/^eyJ/);
  });
});

describe('signAccessToken refuses bad input', () => {
  it.each([
    ['sub with $', { sub: 'a$b' }],
    ['gid with [', { gid: 'g[1' }],
    ['scope offline_access', { scope: 'offline_access' }],
    ['scope unknown', { scope: 'lists:admin' }],
    ['client_id empty', { client_id: '' }],
  ])('%s', async (_n, over) => {
    await rejects(T.signAccessToken({ ...BASE, ...over } as any, NOW), 'server_error');
  });
});

describe('missing issuer or MCP url', () => {
  it.each(['CONNECTOR_ISSUER', 'CONNECTOR_MCP_URL'])('%s unset fails closed', async name => {
    let T2!: typeof import('../tokens');
    const saved = ENV[name];
    delete ENV[name];
    jest.isolateModules(() => { T2 = require('../tokens'); });
    ENV[name] = saved;
    await rejects(T2.signAccessToken(BASE, NOW), 'server_error');
    await rejects(T2.verifyAccessToken('a.b.c', NOW), 'server_error');
  });
});

describe('stage separation (cenv)', () => {
  it('production never falls back to CONNECTOR_STAGING_* settings', async () => {
    const saved = { ...ENV };
    for (const k of Object.keys(ENV)) { ENV[k.replace('CONNECTOR_', 'CONNECTOR_STAGING_')] = ENV[k]; delete ENV[k]; }
    let T2!: typeof import('../tokens');
    jest.isolateModules(() => { T2 = require('../tokens'); });
    try {
      await rejects(T2.signAccessToken(BASE, NOW), 'server_error');
    } finally {
      for (const k of Object.keys(ENV)) delete ENV[k];
      Object.assign(ENV, saved);
    }
  });
  it('the staging copy reads only CONNECTOR_STAGING_* settings', async () => {
    const saved = { ...ENV };
    for (const k of Object.keys(ENV)) { ENV[k.replace('CONNECTOR_', 'CONNECTOR_STAGING_')] = ENV[k]; delete ENV[k]; }
    let T2!: typeof import('../tokens');
    jest.isolateModules(() => {
      jest.doMock('../env.ts', () => {
        const real = jest.requireActual('../env.ts');
        return { ...real, cenv: (n: any) => real.cenv(n, 'staging') };
      });
      T2 = require('../tokens');
    });
    try {
      const c = await T2.verifyAccessToken(await T2.signAccessToken(BASE, NOW), NOW);
      expect(c.iss).toBe(ISS);
    } finally {
      jest.dontMock('../env.ts');
      for (const k of Object.keys(ENV)) delete ENV[k];
      Object.assign(ENV, saved);
    }
  });
});
