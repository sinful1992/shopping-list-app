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
  subtotal: 123.45, totalDiscount: -3.5, store: 'tesco', extractedAt: 1700000000000, confidence: 0.93,
  lineItems: Array.from({ length: 120 }, (_, i) => ({
    description: `TESCO FINEST ITEM NUMBER ${i} `.repeat(3), quantity: 1, unitPrice: 1.5, price: 1.5, vatCode: 'A',
    needsReview: false, needsCheck: i === 3, correctedFrom: null,
  })),
  discounts: [{ description: 'Clubcard Price', amount: -1.25, type: 'loyalty', lineIndex: 4 }],
  vatBreakdown: [{ code: 'A', rate: 0, salesAmount: 100, vatAmount: 0 }, { code: 'B', rate: 20, salesAmount: 23.45, vatAmount: 3.91 }],
});
/** 1 MB in one write, nested so no single string is over the cap (linus #16729). */
const DEEP = { deep: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'y'.repeat(1999)])) };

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

describe('nested objects get past no cap (linus #16729)', () => {
  const L = `/familyGroups/${GROUP}/lists/L1`;
  it('refuses a nested blob under users/<own uid>', async () => {
    await assertFails(update(ref(mal(), `/users/${MAL}`), { junk: DEEP }));
  });
  it('refuses a nested blob inside usageCounters', async () => {
    await assertFails(update(ref(mal(), `/users/${MAL}/usageCounters`), { listsCreated: 0, ocrProcessed: 0, urgentItemsCreated: 0, lastResetDate: 1, junk: DEEP }));
  });
  it('refuses a nested blob on a list, an item, a price record, a layout, an urgent item', async () => {
    await assertFails(set(ref(alice(), L), list({ x: DEEP })));
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/items/I1`), item({ x: DEEP })));
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/priceHistory/P1`), { id: 'P1', itemName: 'Leeks', price: 1, recordedAt: 1, familyGroupId: GROUP, x: DEEP }));
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/storeLayouts/S1`), { storeName: 'Tesco', categoryOrder: { 0: 'Veg' }, familyGroupId: GROUP, createdBy: ALICE, createdAt: 1, x: DEEP }));
    await assertFails(set(ref(alice(), `/urgentItems/${GROUP}/U1`), { name: 'Milk', createdBy: ALICE, createdAt: 1, familyGroupId: GROUP, x: DEEP }));
  });
  it('refuses a nested blob when creating a family', async () => {
    await assertFails(set(ref(mal(), `/familyGroups/${MGROUP}`), {
      id: MGROUP, name: 'M', invitationCode: 'MMMM2222', createdBy: MAL, memberIds: { [MAL]: true }, createdAt: 3, subscriptionTier: 'free', x: DEEP,
    }));
  });
  it('refuses a blob inside receiptData: unknown key, over 999 line items, nested inside a line, huge description', async () => {
    await assertFails(set(ref(alice(), L), list({ receiptData: { ...receiptData(), junk: DEEP } })));
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [String(i), { description: 'x', price: 1 }]));
    await assertFails(set(ref(alice(), L), list({ receiptData: { ...receiptData(), lineItems: many } })));
    await assertFails(set(ref(alice(), L), list({ receiptData: { ...receiptData(), lineItems: [{ description: 'x', extra: DEEP }] } })));
    await assertFails(set(ref(alice(), L), list({ receiptData: { ...receiptData(), lineItems: [{ description: HUGE }] } })));
    await assertFails(set(ref(alice(), L), list({ receiptData: { ...receiptData(), lineItems: [{ description: 'd'.repeat(301) }] } })));
    await assertSucceeds(set(ref(alice(), L), list({ receiptData: { ...receiptData(), lineItems: [{ description: 'd'.repeat(300), price: 1 }] } })));
  });
  it('refuses a nested blob in a category order or category history record', async () => {
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/storeLayouts/S1`), { storeName: 'Tesco', categoryOrder: { 0: DEEP }, familyGroupId: GROUP, createdBy: ALICE, createdAt: 1 }));
    await assertFails(set(ref(alice(), `/familyGroups/${GROUP}/categoryHistory/h1/Veg`), { usageCount: 1, lastUsedAt: 1, createdAt: 1, x: DEEP }));
  });
  it('still allows a store layout with a full category order and a category history record', async () => {
    const order = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [String(i), `Category ${i}`]));
    await assertSucceeds(set(ref(alice(), `/familyGroups/${GROUP}/storeLayouts/S1`), { storeName: 'Tesco', categoryOrder: order, familyGroupId: GROUP, createdBy: ALICE, createdAt: 1, updatedAt: 2 }));
    await assertSucceeds(set(ref(alice(), `/familyGroups/${GROUP}/categoryHistory/h1/Veg`), { usageCount: 3, lastUsedAt: 2, createdAt: 1 }));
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
