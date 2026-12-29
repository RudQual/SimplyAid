const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, seedCompany, login, auth, DAY } = require('./helpers');
const StockTransaction = require('../models/StockTransaction');
const { restockPlan } = require('../services/restockService');

let api;
let A;
let B;
let prodKit;
let adminKit;
const tokens = {};

const createKit = async (token, boxId, department, items) => {
  const res = await api.post('/api/inventory/boxes').set(auth(token)).send({ boxId, location: 'Hall', department: String(department._id), classType: 'B' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const kit = res.body.data;
  for (const [item, quantity] of items) {
    const r = await api.post(`/api/inventory/boxes/${kit._id}/items/${item._id}/restock`).set(auth(token))
      .send({ quantity, expiryDate: new Date(Date.now() + 400 * DAY).toISOString() });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return kit;
};
/** Write past usage straight into the ledger. */
const used = (company, kit, item, daysAgo, quantity, shortfall = 0) => StockTransaction.collection.insertOne({
  company: company._id, box: kit._id && new (require('mongoose').Types.ObjectId)(String(kit._id)), item: item._id, type: 'dispense',
  quantityChange: -quantity, quantityBefore: quantity, quantityAfter: 0, shortfall, createdAt: new Date(Date.now() - daysAgo * DAY - 3600000)
});
const plan = (token, params = '') => api.get(`/api/restock${params}`).set(auth(token));

before(async () => {
  api = await start();
  A = await seedCompany('ACME');
  B = await seedCompany('BETA');
  for (const [name, user] of Object.entries({
    admin: A.byRole('admin'), doctor: A.byRole('doctor'), manager: A.byRole('manager', 0), employee: A.byRole('employee'), other: B.byRole('doctor')
  })) tokens[name] = await login(api, user);
  prodKit = await createKit(tokens.doctor, 'P-1', A.prod, [[A.items[0], 5], [A.items[1], 2]]);
  adminKit = await createKit(tokens.doctor, 'A-1', A.admin, [[A.items[0], 1], [A.items[1], 2]]);
});
after(stop);

describe('Restock plan', () => {
  test('without history it only fills kits up to the required quantity', async () => {
    const { data } = (await plan(tokens.doctor)).body;
    assert.equal(data.enoughHistory, false);
    assert.equal(data.suggestions.length, 1);
    const [s] = data.suggestions;
    assert.deepEqual([s.kit.boxId, s.item.name, s.usable, s.required, s.quantity, s.urgency], ['A-1', 'Bandage ACME', 1, 4, 3, 'now']);
    // P-1 holds 5 and needs 4, so it can give one
    assert.deepEqual([s.moves.map((m) => [m.from.boxId, m.quantity]), s.buy, data.purchaseList[0].quantity], [[['P-1', 1]], 2, 2]);
  });

  test('following the advice to move works, and changes the plan', async () => {
    const [s] = (await plan(tokens.doctor)).body.data.suggestions;
    const move = (from, to, quantity) => api.post(`/api/inventory/boxes/${from}/items/${s.item._id}/transfer`).set(auth(tokens.doctor)).send({ to, quantity });
    assert.equal((await move(s.moves[0].from._id, s.kit._id, 1)).status, 200);
    const [next] = (await plan(tokens.doctor)).body.data.suggestions;
    assert.deepEqual([next.kit.boxId, next.quantity, next.moves, next.buy], ['A-1', 2, [], 2]);
    assert.equal((await move(s.kit._id, s.moves[0].from._id, 1)).status, 200);
  });

  test('regular use leads to an order before the kit falls short', async () => {
    for (let day = 0; day < 60; day += 2) await used(A.company, prodKit, A.items[0], day, 1);
    const { data } = (await plan(tokens.doctor)).body;
    assert.equal(data.enoughHistory, true);
    assert.equal(data.method.tested, true);
    const s = data.suggestions.find((x) => x.kit.boxId === 'P-1');
    assert.equal(s.item.name, 'Bandage ACME');
    assert.equal(s.urgency, 'soon');
    assert.ok(s.usedPerMonth > 12 && s.usedPerMonth <= 15, String(s.usedPerMonth));
    const total = data.suggestions.filter((x) => x.item.name === 'Bandage ACME').reduce((sum, x) => sum + x.quantity, 0);
    assert.deepEqual(data.purchaseList.map((p) => [p.item.name, p.kits, p.quantity, p.urgency]), [['Bandage ACME', 2, total, 'now']]);
  });

  test('a longer delivery time or cover never lowers the order', async () => {
    const quantity = async (params) => (await plan(tokens.doctor, params)).body.data.purchaseList[0].quantity;
    const normal = await quantity('?leadDays=7&coverDays=30');
    assert.ok(await quantity('?leadDays=20&coverDays=30') > normal);
    assert.ok(await quantity('?leadDays=7&coverDays=90') > normal);
  });

  test('units that were needed but missing count as demand', async () => {
    const before = await restockPlan(A.company._id);
    await used(A.company, prodKit, A.items[1], 5, 0, 9);
    const after = await restockPlan(A.company._id);
    const find = (p) => p.suggestions.find((s) => s.kit.boxId === 'P-1' && s.item.name === 'Antiseptic ACME');
    assert.equal(find(before), undefined);
    assert.ok(find(after).usedPerMonth > 4);
  });

  test('managers only get their own department, whatever they ask for', async () => {
    const kits = (res) => [...new Set(res.body.data.suggestions.map((s) => s.kit.boxId))].sort();
    assert.deepEqual(kits(await plan(tokens.doctor)), ['A-1', 'P-1']);
    assert.deepEqual(kits(await plan(tokens.manager)), ['P-1']);
    assert.deepEqual(kits(await plan(tokens.manager, `?department=${A.admin._id}`)), ['P-1']);
    const admin = await plan(tokens.admin, `?department=${A.admin._id}`);
    assert.deepEqual(kits(admin), ['A-1']);
    assert.ok(admin.body.data.suggestions.every((s) => s.moves.length === 0), 'no moves out of departments that are not shown');
  });

  test('is closed to employees and never shows another company', async () => {
    assert.equal((await plan(tokens.employee)).status, 403);
    assert.equal((await api.get('/api/restock')).status, 401);
    const other = await plan(tokens.other);
    assert.equal(other.status, 200);
    assert.deepEqual([other.body.data.suggestions, other.body.data.historyDays], [[], 0]);
  });

  test('rejects settings out of range', async () => {
    for (const q of ['?leadDays=-1', '?leadDays=61', '?coverDays=0', '?coverDays=9999', '?leadDays=abc', '?department=x']) {
      assert.equal((await plan(tokens.doctor, q)).status, 400, q);
    }
  });

  test('retired kits are left out', async () => {
    const res = await api.delete(`/api/inventory/boxes/${adminKit._id}`).set(auth(tokens.doctor)).send({ reason: 'Moved' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok((await plan(tokens.doctor)).body.data.suggestions.every((s) => s.kit.boxId === 'P-1'));
  });

  test('ten days of history is not enough to forecast from', async () => {
    const kit = await createKit(tokens.other, 'B-1', B.prod, [[B.items[0], 4], [B.items[1], 2]]);
    await used(B.company, kit, B.items[0], 10, 8);
    await used(B.company, kit, B.items[0], 3, 8);
    const { data } = (await plan(tokens.other)).body;
    assert.deepEqual([data.historyDays, data.enoughHistory, data.suggestions], [10, false, []]);
  });
});
