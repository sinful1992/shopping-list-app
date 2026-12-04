/**
 * Task 220: the consent's Firebase ID-token check (connector-auth/idtoken.ts), AS-T8a/T8e.
 * Real RS256 signatures with a throwaway key; the Google key endpoint is a fake fetch.
 */
import { webcrypto } from 'crypto';

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;
(globalThis as any).Deno = { env: { get: () => undefined } };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const I = require('../../../connector-auth/idtoken') as typeof import('../../../connector-auth/idtoken');

const subtle = (globalThis as any).crypto.subtle as SubtleCrypto;
const PROJECT = 'shop-123';
const NOW = 1_800_000_000_000;
const t = Math.floor(NOW / 1000);
const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

let priv: CryptoKey, pubJwk: any, otherPriv: CryptoKey;
beforeAll(async () => {
  const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const kp = (await subtle.generateKey(alg, true, ['sign', 'verify'])) as CryptoKeyPair;
  priv = kp.privateKey;
  pubJwk = { ...(await subtle.exportKey('jwk', kp.publicKey)), kid: 'kid1', alg: 'RS256', use: 'sig' };
  otherPriv = ((await subtle.generateKey(alg, true, ['sign', 'verify'])) as CryptoKeyPair).privateKey;
});

async function token(over: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: CryptoKey = priv) {
  const input = `${part({ alg: 'RS256', kid: 'kid1', typ: 'JWT', ...header })}.${part({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'uidA', auth_time: t - 60, iat: t - 30, exp: t + 3000,
    email: 'a@example.com', ...over,
  })}`;
  const sig = await subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(input));
  return `${input}.${Buffer.from(new Uint8Array(sig)).toString('base64url')}`;
}

function verifier(o: { projectId?: string; keys?: () => any[]; status?: number; cache?: string } = {}) {
  const calls: string[] = [];
  let clock = NOW;
  const v = I.createIdTokenVerifier({
    projectId: o.projectId ?? PROJECT,
    now: () => clock,
    fetch: async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ keys: o.keys ? o.keys() : [pubJwk] }), {
        status: o.status ?? 200, headers: { 'cache-control': o.cache ?? 'public, max-age=99999' },
      });
    },
  });
  return { v, calls, tick: (ms: number) => { clock += ms; } };
}

it('a valid token → uid, auth_time and email', async () => {
  const { v, calls } = verifier();
  expect(await v(await token())).toEqual({ uid: 'uidA', auth_time: t - 60, email: 'a@example.com' });
  expect(calls).toEqual([I.JWK_URL]);
});

it('AS-T8e: another project, issuer or audience → refused', async () => {
  const { v } = verifier();
  for (const over of [{ aud: 'other-project' }, { iss: 'https://securetoken.google.com/other-project' }, { iss: `https://evil.example/${PROJECT}` }]) {
    await expect(v(await token(over))).rejects.toThrow();
  }
  const other = verifier({ projectId: 'other-project' });
  await expect(other.v(await token())).rejects.toThrow('bad aud');
});

it('AS-T8a: expired, future-issued, missing/odd sub or auth_time → refused', async () => {
  const { v } = verifier();
  for (const over of [{ exp: t }, { exp: t - 1 }, { exp: undefined }, { iat: t + 301 }, { iat: undefined }, { sub: '' }, { sub: 5 },
    { sub: 'x'.repeat(129) }, { auth_time: undefined }, { auth_time: 't' }, { auth_time: t + 301 }]) {
    await expect(v(await token(over))).rejects.toThrow();
  }
  await expect(v(await token({ iat: t + 299 }))).resolves.toBeTruthy();
});

it('signature: another key, a tampered payload, alg none/HS256, missing or unknown kid → refused', async () => {
  const { v } = verifier();
  await expect(v(await token({}, {}, otherPriv))).rejects.toThrow('bad signature');
  const good = await token();
  const [h, , s] = good.split('.');
  await expect(v(`${h}.${part({ sub: 'uidB', aud: PROJECT })}.${s}`)).rejects.toThrow();
  await expect(v(`${part({ alg: 'none', kid: 'kid1' })}.${good.split('.')[1]}.`)).rejects.toThrow('bad header');
  await expect(v(await token({}, { alg: 'HS256' }))).rejects.toThrow('bad header');
  await expect(v(await token({}, { kid: undefined }))).rejects.toThrow('bad header');
  await expect(v(await token({}, { kid: 'nope' }))).rejects.toThrow('unknown key');
});

it('malformed input never throws anything but a plain refusal', async () => {
  const { v } = verifier();
  await expect(v(await token({ pad: 'x'.repeat(4000) }))).rejects.toThrow('bad token'); // signed, but over 4 KB
  for (const bad of ['', 'a.b', 'a.b.c.d', '!!.??.**', `${'x'.repeat(5000)}`, 'e30.e30.e30', undefined as any, 5 as any]) {
    await expect(v(bad)).rejects.toThrow();
  }
});

it('keys are cached (max-age, at most 6 h); an unknown kid fetches once more', async () => {
  const { v, calls, tick } = verifier();
  await v(await token());
  await v(await token());
  expect(calls).toHaveLength(1);
  await expect(v(await token({}, { kid: 'rotated' }))).rejects.toThrow('unknown key');
  expect(calls).toHaveLength(2);
  tick(6 * 3600_000 + 1);
  await v(await token({ exp: t + 99_999 }));
  expect(calls).toHaveLength(3);
});

it('concurrent first calls share one key fetch; a failing key endpoint refuses', async () => {
  const { v, calls } = verifier();
  const tk = await token();
  await Promise.all([v(tk), v(tk), v(tk)]);
  expect(calls).toHaveLength(1);
  const down = verifier({ status: 503 });
  await expect(down.v(tk)).rejects.toThrow('signing keys unavailable');
});

it('no project id configured → refused before any fetch', async () => {
  const { v, calls } = verifier({ projectId: '' });
  await expect(v(await token())).rejects.toThrow('project id not configured');
  expect(calls).toEqual([]);
});

it('non-RSA keys in the key set are skipped', async () => {
  const { v } = verifier({ keys: () => [{ kty: 'EC', kid: 'kid1', crv: 'P-256', x: 'a', y: 'b' }, { kty: 'RSA', kid: 'bad', n: '!!', e: 'AQAB' }] });
  await expect(v(await token())).rejects.toThrow('unknown key');
});
