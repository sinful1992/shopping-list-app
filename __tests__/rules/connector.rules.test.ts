/**
 * Task 220, CONTRACT Interface B: the hosted connector's records under connector/ and the
 * service identity 'svc:connector' (database override uid used by connector-auth / connector-mcp).
 *
 * - svc reads and writes only connector/; it can never read family data or make itself a member.
 * - A user reads and may delete (never write) their own grants/made/audit; nothing else under connector/.
 *
 * Run with `npm run test:rules`.
 */
import { assertSucceeds, assertFails, RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { ref, set, get, update, remove, push } from 'firebase/database';

const { createTestEnv, makeUser, makeGroup, makeJoinRequest } = require('./helpers');

const SVC = 'svc:connector';
const ALICE = 'alice-uid';
const BOB = 'bob-uid';
const G = '-NfamilyA';
const NOW = 1764763200000;

let testEnv: RulesTestEnvironment;
const svc = () => testEnv.authenticatedContext(SVC).database();
const user = (uid: string) => testEnv.authenticatedContext(uid, { email: `${uid}@example.com` }).database();
const anon = () => testEnv.unauthenticatedContext().database();

const grant = { client_id: 'https://claude.ai/oauth/claude-code-client-metadata', client_name: 'Claude', scopes: { 'lists:read': true }, created_at: NOW, last_used_at: NOW };

beforeAll(async () => { testEnv = await createTestEnv(); });
afterAll(async () => { await testEnv.cleanup(); });
beforeEach(async () => {
  await testEnv.clearDatabase();
  await testEnv.withSecurityRulesDisabled(async ctx => {
    const db = ctx.database();
    await set(ref(db, `users/${ALICE}`), makeUser(ALICE, `${ALICE}@example.com`, 'Alice', G));
    await set(ref(db, `users/${BOB}`), makeUser(BOB, `${BOB}@example.com`, 'Bob', null));
    await set(ref(db, `familyGroups/${G}`), makeGroup(G, ALICE, { [ALICE]: true }, 'FAMC0DE1'));
    await set(ref(db, `familyGroups/${G}/lists/L1`), { name: 'Weekly', createdBy: ALICE, createdAt: NOW, familyGroupId: G });
    await set(ref(db, `invitations/FAMC0DE1`), { groupId: G, createdAt: NOW });
    await set(ref(db, `connector/grants/${ALICE}/g1`), grant);
    await set(ref(db, `connector/grants/${ALICE}/g2`), grant);
    await set(ref(db, `connector/grants/${BOB}/g9`), grant);
    await set(ref(db, `connector/made/${ALICE}/L1`), { gid: 'g1', at: NOW });
    await set(ref(db, `connector/audit/${ALICE}/a1`), { at: NOW, gid: 'g1', client_name: 'Claude', tool: 'list_lists', list_id: null, list_name: null, count: null, result: 'ok' });
    await set(ref(db, `connector/refresh/g1`), { uid: ALICE, client_id: grant.client_id, pepper_id: 'p1', hash: 'h', prev_hash: null, rotated_at: NOW, enc_successor: null, idle_exp: NOW, abs_exp: NOW });
    await set(ref(db, `connector/pending/r1`), { client_id: 'c', exp: NOW });
    await set(ref(db, `connector/codes/c1`), { uid: ALICE, gid: 'g1', exp: NOW });
    await set(ref(db, `connector/rate/u_${ALICE}_m_1`), { n: 1, window: 1 });
    await set(ref(db, `connector/clients/k1`), { doc: {}, fetched_at: NOW });
  });
});

const SVC_ONLY = ['refresh/g1', 'pending/r1', 'codes/c1', 'rate', 'clients/k1'];
const USER_OWN = ['grants', 'made', 'audit'];

describe('R-T1 svc reads and writes every connector/ record', () => {
  it.each([...SVC_ONLY, `grants/${ALICE}`, `made/${ALICE}`, `audit/${ALICE}`])('read connector/%s', async p => {
    await assertSucceeds(get(ref(svc(), `connector/${p}`)));
  });
  it('creates, updates, consumes and deletes', async () => {
    const db = svc();
    await assertSucceeds(set(ref(db, 'connector/pending/r2'), { client_id: 'c', exp: NOW }));
    await assertSucceeds(remove(ref(db, 'connector/pending/r2')));
    await assertSucceeds(set(ref(db, `connector/grants/${BOB}/g10`), grant));
    await assertSucceeds(update(ref(db, `connector/grants/${ALICE}/g1`), { last_used_at: NOW + 1 }));
    await assertSucceeds(set(ref(db, `connector/made/${ALICE}/L2`), { gid: 'g1', at: NOW }));
    await assertSucceeds(push(ref(db, `connector/audit/${ALICE}`), { at: NOW, gid: 'g1', tool: 'add_items', result: 'ok' }));
    await assertSucceeds(update(ref(db, 'connector/rate/x'), { n: 2, window: 1 }));
    await assertSucceeds(remove(ref(db, 'connector/refresh/g1')));
  });
});

// A users/<svc> record (planted by someone with rules off) satisfies the other checks, so only the svc
// guard is left to refuse; each R-T2 write test fails if that guard is removed from its rule.
async function seedSvcUser() {
  await testEnv.withSecurityRulesDisabled(async ctx => {
    await set(ref(ctx.database(), `users/${SVC}`), makeUser(SVC, 'svc@example.com', 'svc', null));
  });
}

describe('R-T2 svc reaches nothing outside connector/', () => {
  it.each([`users/${ALICE}`, `users/${SVC}`, `familyGroups/${G}`, `familyGroups/${G}/lists/L1`, `familyGroups/${G}/items`, 'invitations/FAMC0DE1', `urgentItems/${G}`])('cannot read %s', async p => {
    await assertFails(get(ref(svc(), p)));
  });
  it('cannot create a user record for itself', async () => {
    await assertFails(set(ref(svc(), `users/${SVC}`), makeUser(SVC, null, 'svc', null)));
  });
  it('cannot create a family with itself as member', async () => {
    await seedSvcUser();
    await assertFails(set(ref(svc(), 'familyGroups/-Nsvc'), makeGroup('-Nsvc', SVC, { [SVC]: true }, 'SVCCODE1')));
  });
  it('cannot ask to join a family', async () => {
    await seedSvcUser();
    await assertFails(set(ref(svc(), `familyGroups/${G}/joinRequests/${SVC}`), makeJoinRequest(SVC, G, 'svc@example.com', 'svc')));
  });
  it('cannot ask to join even if its token carried an email', async () => {
    await seedSvcUser();
    const db = testEnv.authenticatedContext(SVC, { email: 'svc@example.com' }).database();
    await assertFails(set(ref(db, `familyGroups/${G}/joinRequests/${SVC}`), makeJoinRequest(SVC, G, 'svc@example.com', 'svc')));
  });
  it('cannot write an invitation for a family that does not exist', async () => {
    await assertFails(set(ref(svc(), 'invitations/NEWCODE1'), { groupId: '-Nnone', createdAt: NOW }));
  });
  it('even if planted in memberIds, cannot touch family data', async () => {
    await testEnv.withSecurityRulesDisabled(async ctx => {
      await set(ref(ctx.database(), `users/${SVC}`), makeUser(SVC, null, 'svc', G));
      await set(ref(ctx.database(), `familyGroups/${G}/memberIds/${SVC}`), true);
      await set(ref(ctx.database(), `familyGroups/${G}/joinRequests/${BOB}`), makeJoinRequest(BOB, G, `${BOB}@example.com`, 'Bob'));
    });
    const db = svc();
    await assertFails(get(ref(db, `familyGroups/${G}/lists/L1`)));
    await assertFails(set(ref(db, `familyGroups/${G}/lists/L9`), { name: 'x', createdBy: SVC, createdAt: NOW, familyGroupId: G }));
    await assertFails(remove(ref(db, `familyGroups/${G}/lists/L1`)));
    await assertFails(set(ref(db, `familyGroups/${G}/items/I9`), { name: 'x', listId: 'L1', createdBy: SVC, checked: false }));
    await assertFails(set(ref(db, `familyGroups/${G}/invitationCode`), 'HIJACK01'));
    await assertFails(set(ref(db, `urgentItems/${G}/U1`), { name: 'x', createdBy: SVC, createdAt: NOW, familyGroupId: G }));
    await assertFails(set(ref(db, `familyGroups/${G}/memberIds/${BOB}`), true));
    await assertFails(get(ref(db, `users/${ALICE}`)));
    await assertFails(set(ref(db, `users/${SVC}/familyGroupId`), null));
  });
});

describe('R-T3 users read only their own grants/made/audit', () => {
  it.each(USER_OWN)('reads own connector/%s', async k => {
    await assertSucceeds(get(ref(user(ALICE), `connector/${k}/${ALICE}`)));
  });
  it.each(USER_OWN)("cannot read another user's connector/%s", async k => {
    await assertFails(get(ref(user(BOB), `connector/${k}/${ALICE}`)));
  });
  it.each([...SVC_ONLY, '', 'grants', 'made', 'audit'])('cannot read connector/%s', async p => {
    await assertFails(get(ref(user(ALICE), `connector/${p}`)));
  });
});

describe('R-T4 users may delete, never write, their own records', () => {
  it('cannot widen a grant (scopes, client, new grant)', async () => {
    const db = user(ALICE);
    await assertFails(update(ref(db, `connector/grants/${ALICE}/g1/scopes`), { 'lists:delete': true }));
    await assertFails(set(ref(db, `connector/grants/${ALICE}/g1/client_id`), 'https://evil.example'));
    await assertFails(set(ref(db, `connector/grants/${ALICE}/g3`), grant));
    await assertFails(set(ref(db, `connector/grants/${ALICE}`), { g1: grant }));
  });
  it('cannot even narrow a grant by writing (unticking goes through the AS)', async () => {
    await assertFails(remove(ref(user(ALICE), `connector/grants/${ALICE}/g1/scopes/lists:read`)));
  });
  it('cannot forge a made marker (would let Claude delete a list it did not make)', async () => {
    await assertFails(set(ref(user(ALICE), `connector/made/${ALICE}/L9`), { gid: 'g1', at: NOW }));
    await assertFails(set(ref(user(ALICE), `connector/made/${ALICE}/L1/gid`), 'g2'));
  });
  it('cannot write or rewrite audit entries', async () => {
    await assertFails(push(ref(user(ALICE), `connector/audit/${ALICE}`), { at: NOW, tool: 'x', result: 'ok' }));
    await assertFails(set(ref(user(ALICE), `connector/audit/${ALICE}/a1/result`), 'ok'));
  });
  it('disconnects one grant, the other stays', async () => {
    const db = user(ALICE);
    await assertSucceeds(remove(ref(db, `connector/grants/${ALICE}/g1`)));
    expect((await get(ref(db, `connector/grants/${ALICE}/g2`))).exists()).toBe(true);
  });
  it('disconnect all + account deletion: removes all own grants, markers and audit', async () => {
    const db = user(ALICE);
    await assertSucceeds(remove(ref(db, `connector/grants/${ALICE}`)));
    await assertSucceeds(remove(ref(db, `connector/made/${ALICE}/L1`)));
    await assertSucceeds(remove(ref(db, `connector/made/${ALICE}`)));
    await assertSucceeds(remove(ref(db, `connector/audit/${ALICE}`)));
  });
  it("cannot delete another user's records", async () => {
    await assertFails(remove(ref(user(ALICE), `connector/grants/${BOB}/g9`)));
    await assertFails(remove(ref(user(ALICE), `connector/grants/${BOB}`)));
  });
  it('cannot delete svc-only records (refresh, codes, rate)', async () => {
    for (const p of ['refresh/g1', 'codes/c1', `rate/u_${ALICE}_m_1`, 'pending/r1']) {
      await assertFails(remove(ref(user(ALICE), `connector/${p}`)));
    }
  });
  it('a user named like the service gets nothing extra (only override can carry that uid)', async () => {
    // Firebase Auth never issues 'svc:connector'; db.ts asUser refuses 'svc:*'. This pins that the rules
    // treat the uid itself as the service, so the guard must stay on the server side too.
    await assertFails(get(ref(user(ALICE), 'connector/refresh')));
  });
});

describe('R-T5 signed-out clients get nothing', () => {
  it.each(['connector', `connector/grants/${ALICE}`, 'connector/refresh/g1'])('read %s', async p => {
    await assertFails(get(ref(anon(), p)));
  });
  it('write', async () => {
    await assertFails(set(ref(anon(), 'connector/rate/x'), { n: 1 }));
    await assertFails(remove(ref(anon(), `connector/grants/${ALICE}/g1`)));
  });
});

describe('R-T6 the guard leaves normal users alone', () => {
  it('a member still reads and writes family data, creates a family, asks to join', async () => {
    await assertSucceeds(get(ref(user(ALICE), `familyGroups/${G}/lists/L1`)));
    await assertSucceeds(set(ref(user(ALICE), `familyGroups/${G}/lists/L2`), { name: 'New', createdBy: ALICE, createdAt: NOW, familyGroupId: G }));
    await assertSucceeds(get(ref(user(BOB), 'invitations/FAMC0DE1')));
    await assertSucceeds(set(ref(user(BOB), 'familyGroups/-NbobFam'), makeGroup('-NbobFam', BOB, { [BOB]: true }, 'BOBC0DE1')));
  });
});
