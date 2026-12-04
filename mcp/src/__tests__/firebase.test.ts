import { ToolError } from '../errors';
import { FirebaseClient, isSafeKey, REFRESH_MARGIN_MS } from '../firebase';
import { CONFIG, FakeFirebase, familyTree } from './fakeFirebase';

function setup(opts: { ttl?: number } = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const fake = new FakeFirebase({ tree: familyTree(), now: clock.now, tokenTtlSec: opts.ttl });
  const client = new FirebaseClient(CONFIG, fake.fetch, clock.now);
  return { fake, client, clock };
}

const code = async (p: Promise<unknown>) => { try { await p; return 'resolved'; } catch (e) { return (e as ToolError).code; } };

describe('isSafeKey', () => {
  it.each(['L1', 'abc-DEF_123', 'ünïcødé', 'a'.repeat(768)])('accepts %s', (k) => expect(isSafeKey(k)).toBe(true));
  it.each(['', 'a.b', 'a#b', 'a$b', 'a[b', 'a]b', 'a/b', 'a\nb', 'a\x7fb', 'a'.repeat(769)])('refuses %j', (k) => expect(isSafeKey(k)).toBe(false));
  it('refuses non-strings', () => expect(isSafeKey(undefined as any)).toBe(false));
});

describe('FirebaseClient', () => {
  it('signs in with the password once and reuses the token', async () => {
    const { fake, client } = setup();
    expect(await client.getUid()).toBe('bot');
    expect(await client.get(['users', 'bot', 'familyGroupId'])).toBe('G1');
    expect(await client.get(['familyGroups', 'G1', 'name'])).toBe('The Family');
    expect(fake.signIns).toBe(1);
    const signIn = fake.calls[0];
    expect(signIn.url).toContain('accounts:signInWithPassword?key=test-key');
    expect(JSON.parse(signIn.body!)).toEqual({ email: 'bot@example.com', password: 'pw', returnSecureToken: true });
  });

  it('refreshes with the refresh token shortly before expiry, not with the password', async () => {
    const { fake, client, clock } = setup();
    await client.getUid();
    clock.advance(3600_000 - REFRESH_MARGIN_MS - 1);
    await client.get(['users', 'bot']);
    expect(fake.refreshes).toBe(0);
    clock.advance(2);
    await client.get(['users', 'bot']);
    expect(fake.refreshes).toBe(1);
    expect(fake.signIns).toBe(1);
  });

  it('retries once with a fresh token when the server says the token expired', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.expireAllIdTokens();
    expect(await client.get(['familyGroups', 'G1', 'name'])).toBe('The Family');
    expect(fake.refreshes).toBe(1);
  });

  it('expired again after a fresh refresh is not_signed_in (auth/clock), not retried forever', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.forcedDb.push({ status: 401, body: { error: 'Auth token is expired' } }, { status: 401, body: { error: 'Auth token is expired' } });
    expect(await code(client.get(['users', 'bot']))).toBe('not_signed_in');
    expect(fake.refreshes).toBe(1);
  });

  it('falls back to a password sign-in when the refresh token was revoked', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.revokeRefreshTokens();
    fake.expireAllIdTokens();
    expect(await client.get(['users', 'bot', 'familyGroupId'])).toBe('G1');
    expect(fake.signIns).toBe(2);
  });

  it('rules refusal (another family, memberIds) maps to not_a_member', async () => {
    const { client } = setup();
    expect(await code(client.get(['familyGroups', 'G2', 'lists']))).toBe('not_a_member');
    expect(await code(client.get(['users', 'other']))).toBe('not_a_member');
    expect(await code(client.patch(['familyGroups', 'G1'], { 'memberIds/x': true }))).toBe('not_a_member');
    expect(await code(client.patch(['familyGroups', 'G2'], { 'lists/X9': { name: 'x' } }))).toBe('not_a_member');
  });

  it('a 403 is not_a_member too', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.forced.push({ status: 403, body: { error: 'Forbidden' } });
    expect(await code(client.get(['users', 'bot']))).toBe('not_a_member');
  });

  it('wrong password → not_signed_in, and the message never holds the password', async () => {
    const fake = new FakeFirebase({ tree: familyTree() });
    const client = new FirebaseClient({ ...CONFIG, password: 'wrong-pass' }, fake.fetch);
    await expect(client.getUid()).rejects.toMatchObject({ code: 'not_signed_in', message: 'Firebase sign-in refused: INVALID_LOGIN_CREDENTIALS' });
  });

  it('a disabled account (revoked by USER) → not_signed_in', async () => {
    const fake = new FakeFirebase({ users: { 'bot@example.com': { password: 'pw', uid: 'bot', disabled: true } } });
    const client = new FirebaseClient(CONFIG, fake.fetch);
    await expect(client.getUid()).rejects.toMatchObject({ code: 'not_signed_in', message: expect.stringContaining('USER_DISABLED') });
  });

  it('a sign-in reply without a token is refused', async () => {
    const { fake, client } = setup();
    fake.forced.push({ status: 200, body: { expiresIn: '3600' } });
    expect(await code(client.getUid())).toBe('not_signed_in');
  });

  it('a non-JSON sign-in error body is shown truncated', async () => {
    const { fake, client } = setup();
    fake.forced.push({ status: 502, body: '<html>' + 'x'.repeat(500) });
    await expect(client.getUid()).rejects.toMatchObject({ code: 'not_signed_in' });
  });

  it('a missing expiresIn defaults to one hour', async () => {
    const { fake, client, clock } = setup();
    fake.forced.push({ status: 200, body: { idToken: 'id-x', refreshToken: 'rt-x', localId: 'bot' } });
    await client.getUid();
    clock.advance(3600_000 - REFRESH_MARGIN_MS - 1);
    fake.forced.push({ status: 200, body: 'ok' });
    await client.get(['users', 'bot']);
    expect(fake.signIns).toBe(0);
  });

  it('refuses a token for a different uid after the first sign-in', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.expireAllIdTokens();
    fake.forcedDb.push({ status: 401, body: { error: 'Auth token is expired' } });
    fake.forcedAuth.push({ status: 200, body: { id_token: 'x', refresh_token: 'y', expires_in: '3600', user_id: 'someone-else' } });
    expect(await code(client.get(['users', 'bot']))).toBe('not_signed_in');
  });

  it('network errors are firebase_error and never echo the token-bearing URL', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.forced.push(new Error('ECONNRESET'));
    const err = await client.get(['users', 'bot']).catch((e) => e);
    expect(err).toMatchObject({ code: 'firebase_error', message: 'database request failed: ECONNRESET' });
    expect(err.message).not.toContain('id-bot');
    fake.forced.push(new Error('ENOTFOUND'));
    fake.expireAllIdTokens();
    expect(await code(client.get(['users', 'bot']))).toBe('firebase_error');
  });

  it('sign-in network error is firebase_error', async () => {
    const { fake, client } = setup();
    fake.forced.push(new Error('EAI_AGAIN'));
    expect(await code(client.getUid())).toBe('firebase_error');
  });

  it('server errors are firebase_error with the status', async () => {
    const { fake, client } = setup();
    await client.getUid();
    fake.forced.push({ status: 500, body: { error: 'boom' } });
    await expect(client.get(['users', 'bot'])).rejects.toMatchObject({ code: 'firebase_error', message: 'database GET failed (500): boom' });
    fake.forced.push({ status: 503, body: undefined });
    await expect(client.get(['users', 'bot'])).rejects.toMatchObject({ message: 'database GET failed (503): ' });
  });

  it('refuses unsafe path segments and patch keys before any request', async () => {
    const { fake, client } = setup();
    const before = fake.calls.length;
    expect(await code(client.get(['familyGroups', '../G2']))).toBe('invalid_input');
    expect(await code(client.patch(['familyGroups', 'G1'], { 'items/a.b': {} }))).toBe('invalid_input');
    expect(await code(client.patch(['familyGroups', 'G1'], { 'items//x': {} }))).toBe('invalid_input');
    expect(fake.calls.length).toBe(before);
  });

  it('concurrent calls share one sign-in', async () => {
    const { fake, client } = setup();
    await Promise.all([client.get(['users', 'bot']), client.get(['users', 'bot']), client.getUid()]);
    expect(fake.signIns).toBe(1);
  });

  it('patch writes a multi-path update relative to the base path', async () => {
    const { fake, client } = setup();
    await client.patch(['familyGroups', 'G1'], { 'lists/N1': { id: 'N1', name: 'n' }, 'items/J1': { id: 'J1', listId: 'N1' } });
    expect(fake.tree.familyGroups.G1.lists.N1).toEqual({ id: 'N1', name: 'n' });
    expect(fake.tree.familyGroups.G1.items.J1.listId).toBe('N1');
    const last = fake.calls[fake.calls.length - 1];
    expect(last.method).toBe('PATCH');
    expect(last.url).toMatch(/^https:\/\/fake-rtdb\.example\/familyGroups\/G1\.json\?auth=/);
  });

  it('an empty body reads as null', async () => {
    const { client } = setup();
    expect(await client.get(['users', 'bot', 'nothing'])).toBeNull();
  });
});
