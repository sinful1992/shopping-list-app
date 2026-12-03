/**
 * Task 219: the Claude connector (mcp/) signs in as an ordinary family member ("the bot") and writes over
 * RTDB REST with one multi-path PATCH on familyGroups/<g> per call. These check, on the emulator with the real
 * database.rules.json, that what mcp/src/shapes.ts builds is accepted for the bot's own group, and that the
 * bot's token reaches nothing outside it.
 *
 * Run with `npm run test:rules`.
 */
import { assertSucceeds, assertFails, RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { ref, set, get, update, remove } from 'firebase/database';
import { buildList, buildItem, deleteListPatch, parseShoppingText, ItemInput } from '../../mcp/src/shapes';

const { createTestEnv, asUser, makeUser, makeGroup, makeJoinRequest } = require('./helpers');

const OWNER = 'owner-uid';
const BOT = 'bot-uid';
const MALLORY = 'mallory-uid';
const STRANGER = 'stranger-uid';
const G = '-NfamilyGroup';
const OTHER = '-NotherGroup';
const NOW = 1764763200000;
const BOT_EMAIL = 'claude-bot@example.com';

let testEnv: RulesTestEnvironment;
beforeAll(async () => { testEnv = await createTestEnv(); });
afterAll(async () => { await testEnv.cleanup(); });
beforeEach(async () => {
  await testEnv.clearDatabase();
  await testEnv.withSecurityRulesDisabled(async ctx => {
    const db = ctx.database();
    await set(ref(db, `/users/${OWNER}`), makeUser(OWNER, 'owner@example.com', 'Owner', G));
    await set(ref(db, `/users/${BOT}`), makeUser(BOT, BOT_EMAIL, 'Claude', G));
    await set(ref(db, `/users/${MALLORY}`), makeUser(MALLORY, 'm@example.com', 'Mallory', OTHER));
    await set(ref(db, `/users/${STRANGER}`), makeUser(STRANGER, 's@example.com', 'Stranger', null));
    await set(ref(db, `/familyGroups/${G}`), makeGroup(G, OWNER, { [OWNER]: true, [BOT]: true }, 'FAMC0DE1'));
    await set(ref(db, `/familyGroups/${OTHER}`), makeGroup(OTHER, MALLORY, { [MALLORY]: true }, 'OTHERC0D'));
    await set(ref(db, `/familyGroups/${OTHER}/lists/OL1`), buildList('Mallory shop', MALLORY, OTHER, NOW, 'OL1'));
    await set(ref(db, `/familyGroups/${OTHER}/items/OI1`), buildItem({ name: 'Secret' }, 'OL1', MALLORY, 1, NOW, 'OI1'));
    await set(ref(db, `/familyGroups/${G}/lists/FL1`), buildList('Weekly', OWNER, G, NOW, 'FL1'));
  });
});

const bot = () => asUser(testEnv, BOT, BOT_EMAIL);
const fb = <T extends object>(v: T): Record<string, unknown> => JSON.parse(JSON.stringify(v));

/** The body the server PATCHes to familyGroups/<g>: a new list and its items, ids as keys. */
function createPatch(group: string, name: string, inputs: ItemInput[], listId = 'L1') {
  // The exact objects the server PATCHes, id field included (like the app's own createList/addItem).
  const list = buildList(name, BOT, group, NOW, listId);
  const patch: Record<string, unknown> = { [`lists/${list.id}`]: fb(list) };
  inputs.forEach((input, n) => {
    const item = buildItem(input, list.id, BOT, n, NOW, `${listId}-I${n}`);
    patch[`items/${item.id}`] = fb(item);
  });
  return patch;
}

describe('the bot in its own family group', () => {
  it('reads its own profile to find its group id', async () => {
    const me = await assertSucceeds(get(ref(bot(), `/users/${BOT}/familyGroupId`)));
    expect(me.val()).toBe(G);
  });

  it('reads the group, its lists and items', async () => {
    await assertSucceeds(get(ref(bot(), `/familyGroups/${G}/lists`)));
    await assertSucceeds(get(ref(bot(), `/familyGroups/${G}/items`)));
    expect((await get(ref(bot(), `/familyGroups/${G}/name`))).val()).toBe('Test Family');
  });

  it('creates the whole Tesco list (list + 45 items) in one multi-path PATCH', async () => {
    const TESCO = parseShoppingText(require('fs').readFileSync(
      require('path').join(__dirname, '..', '..', 'mcp', 'src', '__tests__', 'fixtures', 'tesco-218.txt'), 'utf8'));
    expect(TESCO).toHaveLength(45);
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), createPatch(G, 'Tesco week 3 Dec', TESCO)));
    const items = (await get(ref(bot(), `/familyGroups/${G}/items`))).val();
    expect(Object.keys(items)).toHaveLength(45);
    expect((await get(ref(bot(), `/familyGroups/${G}/lists/L1`))).val()).toMatchObject({ name: 'Tesco week 3 Dec', status: 'active', createdBy: BOT });
  });

  it('adds items to a list the owner made', async () => {
    const item = buildItem({ name: 'Milk', quantity: 2, unit: '2L' }, 'FL1', BOT, 9, NOW, 'X1');
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), { [`items/${item.id}`]: fb(item) }));
  });

  it('the same PATCH again (a retry) is accepted and does not double anything', async () => {
    const patch = createPatch(G, 'Retry', [{ name: 'A' }, { name: 'B' }]);
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), patch));
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), patch));
    expect(Object.keys((await get(ref(bot(), `/familyGroups/${G}/items`))).val())).toHaveLength(2);
  });

  it('deletes its list the way the app does (status deleted)', async () => {
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), createPatch(G, 'Claude test', [{ name: 'A' }])));
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), deleteListPatch({ id: 'L1' }, BOT, NOW)));
    expect((await get(ref(bot(), `/familyGroups/${G}/lists/L1/status`))).val()).toBe('deleted');
  });

  it('a list or item missing a required field is still refused (validate runs on PATCH)', async () => {
    await assertFails(update(ref(bot(), `/familyGroups/${G}`), { 'items/bad': { name: 'A', listId: 'FL1', createdBy: BOT } }));
    await assertFails(update(ref(bot(), `/familyGroups/${G}`), { 'lists/bad': { name: 'A', createdBy: BOT, familyGroupId: G } }));
  });
});

describe('the bot cannot reach outside its group', () => {
  it('cannot read another group, its lists or items', async () => {
    await assertFails(get(ref(bot(), `/familyGroups/${OTHER}`)));
    await assertFails(get(ref(bot(), `/familyGroups/${OTHER}/lists`)));
    await assertFails(get(ref(bot(), `/familyGroups/${OTHER}/items/OI1`)));
  });

  it('cannot write a list or items into another group, even with a matching familyGroupId', async () => {
    await assertFails(update(ref(bot(), `/familyGroups/${OTHER}`), createPatch(OTHER, 'Spam', [{ name: 'A' }])));
    await assertFails(update(ref(bot(), `/familyGroups/${OTHER}`), deleteListPatch({ id: 'OL1' }, BOT, NOW)));
  });

  it('cannot read the root, all groups or all users', async () => {
    await assertFails(get(ref(bot(), '/')));
    await assertFails(get(ref(bot(), '/familyGroups')));
    await assertFails(get(ref(bot(), '/users')));
  });

  it('cannot read or write a user outside its family', async () => {
    await assertFails(get(ref(bot(), `/users/${MALLORY}`)));
    await assertFails(get(ref(bot(), `/users/${STRANGER}`)));
    await assertFails(set(ref(bot(), `/users/${MALLORY}/familyGroupId`), G));
  });

  it("cannot write its family members' profiles", async () => {
    await assertFails(set(ref(bot(), `/users/${OWNER}/displayName`), 'Hacked'));
    await assertFails(remove(ref(bot(), `/users/${OWNER}`)));
  });

  it('cannot move itself into another group', async () => {
    await assertFails(set(ref(bot(), `/users/${BOT}/familyGroupId`), OTHER));
  });

  it('cannot add a member without a join request, or add itself elsewhere', async () => {
    await assertFails(set(ref(bot(), `/familyGroups/${G}/memberIds/${STRANGER}`), true));
    await assertFails(set(ref(bot(), `/familyGroups/${OTHER}/memberIds/${BOT}`), true));
  });

  it('cannot change the subscription tier', async () => {
    await assertFails(set(ref(bot(), `/familyGroups/${G}/subscriptionTier`), 'family'));
  });

  it('cannot replace the whole group node', async () => {
    await assertFails(set(ref(bot(), `/familyGroups/${G}`), makeGroup(G, BOT, { [BOT]: true }, 'NEWC0DE1')));
  });
});

describe('before USER approves it (not a member yet)', () => {
  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async ctx => {
      const db = ctx.database();
      await set(ref(db, `/familyGroups/${G}/memberIds/${BOT}`), null);
      await set(ref(db, `/users/${BOT}/familyGroupId`), null);
      await set(ref(db, `/familyGroups/${G}/joinRequests/${BOT}`), makeJoinRequest(BOT, G, BOT_EMAIL, 'Claude'));
    });
  });

  it('reads nothing of the family and writes nothing', async () => {
    await assertFails(get(ref(bot(), `/familyGroups/${G}/lists`)));
    await assertFails(update(ref(bot(), `/familyGroups/${G}`), createPatch(G, 'Early', [{ name: 'A' }])));
  });

  it('cannot approve its own join request', async () => {
    await assertFails(set(ref(bot(), `/familyGroups/${G}/memberIds/${BOT}`), true));
    await assertFails(set(ref(bot(), `/familyGroups/${G}/joinRequests/${BOT}/status`), 'approved'));
  });

  it('after the owner approves it, it can write', async () => {
    const owner = asUser(testEnv, OWNER, 'owner@example.com');
    await assertSucceeds(set(ref(owner, `/familyGroups/${G}/memberIds/${BOT}`), true));
    await assertSucceeds(update(ref(bot(), `/familyGroups/${G}`), createPatch(G, 'Now', [{ name: 'A' }])));
  });

  it('after the owner removes it again, it is locked out', async () => {
    await testEnv.withSecurityRulesDisabled(async ctx => {
      await set(ref(ctx.database(), `/familyGroups/${G}/memberIds/${BOT}`), true);
      await set(ref(ctx.database(), `/familyGroups/${G}/memberIds/${BOT}`), null);
    });
    await assertFails(get(ref(bot(), `/familyGroups/${G}/lists`)));
    await assertFails(update(ref(bot(), `/familyGroups/${G}`), createPatch(G, 'Gone', [{ name: 'A' }])));
  });
});
