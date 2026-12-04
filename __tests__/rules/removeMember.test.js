/**
 * Task 222, A10 (linus #16741): nobody could remove another member, so an unwanted member (an ex-partner, someone
 * let in through a leaked invite code) kept reading every list for ever. Now the family's creator, while still a
 * member, can remove another member; nobody else can, and nobody can remove the creator.
 *
 * Run with `npm run test:rules`.
 */
const { assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { ref, set, remove, get } = require('firebase/database');
const { createTestEnv, asUser, makeUser, makeGroup, makeJoinRequest } = require('./helpers');

const CREATOR = 'creator-uid';
const BOB = 'bob-uid';
const EVE = 'eve-uid';
const OUT = 'outsider-uid';
const GROUP = '-NgroupRemove1';
const M = (uid) => `/familyGroups/${GROUP}/memberIds/${uid}`;
const JR = (uid) => `/familyGroups/${GROUP}/joinRequests/${uid}`;
const email = (uid) => `${uid}@example.com`;

let testEnv;
beforeAll(async () => { testEnv = await createTestEnv(); });
afterAll(async () => { await testEnv.cleanup(); });
beforeEach(async () => {
  await testEnv.clearDatabase();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.database();
    await set(ref(db, `/familyGroups/${GROUP}`), makeGroup(GROUP, CREATOR, { [CREATOR]: true, [BOB]: true, [EVE]: true }, 'REMV2345'));
    for (const u of [CREATOR, BOB, EVE]) await set(ref(db, `/users/${u}`), makeUser(u, email(u), u, GROUP));
    await set(ref(db, `/users/${OUT}`), makeUser(OUT, email(OUT), 'Out', null));
    await set(ref(db, JR(EVE)), makeJoinRequest(EVE, GROUP, email(EVE), 'Eve', 'approved'));
  });
});
const as = (uid) => asUser(testEnv, uid, email(uid));
const member = async (uid) => {
  let v;
  await testEnv.withSecurityRulesDisabled(async (ctx) => { v = (await get(ref(ctx.database(), M(uid)))).val(); });
  return v;
};

describe('A10: the creator can remove a member', () => {
  it('creator removes Eve, and Eve then reads nothing of the family', async () => {
    await assertSucceeds(remove(ref(as(CREATOR), M(EVE))));
    expect(await member(EVE)).toBeNull();
    await assertFails(get(ref(as(EVE), `/familyGroups/${GROUP}/lists`)));
    await assertFails(get(ref(as(EVE), `/familyGroups/${GROUP}/createdAt`)));
  });
  it('creator also clears Eve\'s join request, so nobody can re-approve it by mistake', async () => {
    await assertSucceeds(remove(ref(as(CREATOR), M(EVE))));
    await assertSucceeds(remove(ref(as(CREATOR), JR(EVE))));
  });
  it('a removed member cannot put themselves back', async () => {
    await assertSucceeds(remove(ref(as(CREATOR), M(EVE))));
    await assertFails(set(ref(as(EVE), M(EVE)), true));
  });
});

describe('A10: everyone else is refused', () => {
  it('an ordinary member cannot remove another member', async () => {
    await assertFails(remove(ref(as(BOB), M(EVE))));
  });
  it('nobody can remove the creator', async () => {
    await assertFails(remove(ref(as(BOB), M(CREATOR))));
  });
  it('an outsider cannot remove anyone', async () => {
    await assertFails(remove(ref(as(OUT), M(EVE))));
  });
  it('a creator who has left the family cannot remove anyone', async () => {
    await assertSucceeds(remove(ref(as(CREATOR), M(CREATOR))));
    await assertFails(remove(ref(as(CREATOR), M(EVE))));
  });
  it('the creator cannot use removal to write anything but a delete', async () => {
    await assertFails(set(ref(as(CREATOR), M(OUT)), true));
  });
  it('a member still leaves on their own (unchanged)', async () => {
    await assertSucceeds(remove(ref(as(BOB), M(BOB))));
  });
});
