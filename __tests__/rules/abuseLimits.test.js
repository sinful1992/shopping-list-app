/**
 * Task 222, A-ada-2: size and shape limits.
 *
 * Attack: any free sign-up can write megabyte strings into the database, and a stranger can write a join
 * request with any payload under ANY family whose id they know (the victim family's phones download it).
 * RTDB rules cannot count records or total bytes, so this caps each text field and closes the shape of the
 * records a stranger can write (joinRequests, invitations). The "still allowed" cases are the app's own writes.
 *
 * Run with `npm run test:rules`.
 */
const { assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { ref, set, update } = require('firebase/database');
const { createTestEnv, asUser, makeUser, makeGroup, makeJoinRequest } = require('./helpers');

const ALICE = 'alice-uid';
const ALICE_EMAIL = 'alice@example.com';
const MAL = 'mallory-uid';
const MAL_EMAIL = 'mallory@example.com';
const GROUP = '-NgroupVictim1';
const MGROUP = '-NgroupMallory';
const HUGE = 'x'.repeat(100_000);
const CAP = 2000;

let testEnv;
beforeAll(async () => { testEnv = await createTestEnv(); });
afterAll(async () => { await testEnv.cleanup(); });
beforeEach(async () => {
  await testEnv.clearDatabase();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.database();
    await set(ref(db, `/familyGroups/${GROUP}`), makeGroup(GROUP, ALICE, { [ALICE]: true }, 'ABCD2345'));
    await set(ref(db, `/users/${ALICE}`), makeUser(ALICE, ALICE_EMAIL, 'Alice', GROUP));
    await set(ref(db, `/users/${MAL}`), makeUser(MAL, MAL_EMAIL, 'Mallory', null));
  });
});
const alice = () => asUser(testEnv, ALICE, ALICE_EMAIL);
const mal = () => asUser(testEnv, MAL, MAL_EMAIL);

const list = (over = {}) => ({
  id: 'L1', name: 'Weekly shop', familyGroupId: GROUP, createdBy: ALICE, createdAt: 1700000000000,
  status: 'active', storeName: 'Tesco', budget: 80, archived: false, ...over,
});
const item = (over = {}) => ({
  id: 'I1', name: 'Leeks', listId: 'L1', createdBy: ALICE, checked: false, quantity: '2', unitQty: 2,
  price: 1.38, category: 'Vegetables', measurementValue: null, measurementUnit: null, updatedAt: 1700000000001,
  sortOrder: 0, ...over,
});
const receiptData = () => ({
  merchantName: 'Tesco Extra', purchaseDate: '2026-12-01', currency: 'GBP', totalAmount: 123.45,
  lineItems: Array.from({ length: 80 }, (_, i) => ({ description: `TESCO FINEST ITEM NUMBER ${i} `.repeat(3), price: 1.5, quantity: 1 })),
  rawText: 'line\n'.repeat(3000),
});

describe('joinRequests: a stranger writes into someone else\'s family', () => {
  const REQ = `/familyGroups/${GROUP}/joinRequests/${MAL}`;
  it('refuses a huge displayName', async () => {
    await assertFails(set(ref(mal(), REQ), makeJoinRequest(MAL, GROUP, MAL_EMAIL, HUGE)));
  });
  it('refuses extra fields (a payload smuggled next to the six known ones)', async () => {
    await assertFails(set(ref(mal(), REQ), { ...makeJoinRequest(MAL, GROUP, MAL_EMAIL, 'Mallory'), junk: 'x' }));
  });
  it('refuses a nested object in a known field', async () => {
    await assertFails(set(ref(mal(), REQ), { ...makeJoinRequest(MAL, GROUP, MAL_EMAIL, 'Mallory'), displayName: { a: 'b' } }));
  });
  it('still allows the app\'s join request (one update with pendingGroupId)', async () => {
    await assertSucceeds(update(ref(mal()), {
      [REQ]: makeJoinRequest(MAL, GROUP, MAL_EMAIL, 'Mallory Smith-Jones'),
      [`/users/${MAL}/pendingGroupId`]: GROUP,
    }));
  });
});

describe('invitations', () => {
  it('refuses a stranger squatting a code for a family that does not exist', async () => {
    await assertFails(set(ref(mal(), '/invitations/ZZZZ9999'), { groupId: '-Nnope', groupName: 'Free prize', createdAt: 1 }));
  });
  it('refuses a huge groupName', async () => {
    await assertFails(set(ref(alice(), '/invitations/ABCD2345'), { groupId: GROUP, groupName: HUGE, createdAt: 1 }));
  });
  it('refuses extra fields', async () => {
    await assertFails(set(ref(alice(), '/invitations/ABCD2345'), { groupId: GROUP, groupName: 'Fam', createdAt: 1, junk: 'x' }));
  });
  it('still allows a member regenerating the family code (set, as the app does)', async () => {
    await assertSucceeds(set(ref(alice(), '/invitations/QRST6789'), { groupId: GROUP, groupName: 'Test Family', createdAt: 2 }));
  });
  it('still allows the app\'s create-family multi-path update (group + invitation + user pointer)', async () => {
    const g = {
      id: MGROUP, name: 'Mallory Family', invitationCode: 'MMMM2222', createdBy: MAL, memberIds: { [MAL]: true },
      createdAt: 3, subscriptionTier: 'free',
    };
    await assertSucceeds(update(ref(mal()), {
      [`/familyGroups/${MGROUP}`]: g,
      '/invitations/MMMM2222': { groupId: MGROUP, groupName: 'Mallory Family', createdAt: 3 },
      [`/users/${MAL}/familyGroupId`]: MGROUP,
    }));
  });
});

describe('field length caps inside a family', () => {
  const L = `/familyGroups/${GROUP}/lists/L1`;
  const I = `/familyGroups/${GROUP}/items/I1`;
  it('refuses a huge item name', async () => {
    await assertFails(set(ref(alice(), I), item({ name: HUGE })));
  });
  it('refuses a huge unknown item field', async () => {
    await assertFails(set(ref(alice(), I), item({ junk: HUGE })));
  });
  it('refuses a list store name over the cap', async () => {
    await assertFails(set(ref(alice(), L), list({ storeName: 'x'.repeat(CAP + 1) })));
  });
  it('still allows a field at exactly the cap', async () => {
    await assertSucceeds(set(ref(alice(), L), list({ storeName: 'x'.repeat(CAP) })));
  });
  it('still allows a normal list with a large receipt (nested, long raw text)', async () => {
    await assertSucceeds(set(ref(alice(), L), list({ receiptData: receiptData(), receiptUrl: `https://firebasestorage.googleapis.com/v0/b/x/o/${'r'.repeat(300)}?alt=media&token=abc` })));
  });
  it('still allows a normal item and a partial update', async () => {
    await assertSucceeds(set(ref(alice(), I), item()));
    await assertSucceeds(update(ref(alice(), I), { name: 'Leeks (2 bunches)', updatedAt: 1700000000002 }));
  });
  it('refuses a huge urgent item name', async () => {
    await assertFails(set(ref(alice(), `/urgentItems/${GROUP}/U1`), { name: HUGE, createdBy: ALICE, createdAt: 1, familyGroupId: GROUP }));
  });
  it('refuses a huge price-history item name', async () => {
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/priceHistory/P1`), { id: 'P1', itemName: HUGE, price: 1, recordedAt: 1, familyGroupId: GROUP }));
  });
  it('refuses a huge store layout name', async () => {
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/storeLayouts/S1`), { storeName: HUGE, categoryOrder: { 0: 'Veg' }, familyGroupId: GROUP, createdBy: ALICE, createdAt: 1 }));
  });
  it('refuses creating a family with a huge name', async () => {
    await assertFails(set(ref(mal(), `/familyGroups/${MGROUP}`), {
      id: MGROUP, name: HUGE, invitationCode: 'MMMM2222', createdBy: MAL, memberIds: { [MAL]: true }, createdAt: 3, subscriptionTier: 'free',
    }));
  });
});

describe('users/<own uid>', () => {
  it('refuses a huge displayName', async () => {
    await assertFails(update(ref(mal(), `/users/${MAL}`), { displayName: HUGE }));
  });
  it('refuses a huge unknown field', async () => {
    await assertFails(update(ref(mal(), `/users/${MAL}`), { junk: HUGE }));
  });
  it('still allows the app\'s profile write', async () => {
    await assertSucceeds(set(ref(mal(), `/users/${MAL}`), makeUser(MAL, MAL_EMAIL, 'Mallory', null)));
  });
});
