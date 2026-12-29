const { test, before, after, describe, mock } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, seedCompany, login, auth, DAY } = require('./helpers');
const FirstAidBox = require('../models/FirstAidBox');
const StockTransaction = require('../models/StockTransaction');
const { send, deliver, settle, finishOpenTransfers } = require('../services/transferService');
const { restockPlan } = require('../services/restockService');

let api;
let A;
let B;
const tokens = {};
const LATER = () => new Date(Date.now() + 5 * 60 * 1000);
const future = (days) => new Date(Date.now() + days * DAY).toISOString();

let number = 0;
/** A new kit with batches of bandages: [quantity, days until expiry]. */
const kitWith = async (batches = [], { department = A.prod, token = tokens.doctor } = {}) => {
  number += 1;
  const res = await api.post('/api/inventory/boxes').set(auth(token)).send({ boxId: `T-${number}`, location: 'Hall', department: String(department._id), classType: 'B' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  for (const [quantity, days] of batches) {
    const r = await api.post(`/api/inventory/boxes/${res.body.data._id}/items/${bandage()}/restock`).set(auth(token))
      .send({ quantity, expiryDate: future(days), batchNumber: `B${days}`, supplier: 'Acme' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return res.body.data;
};
const bandage = () => String(A.items[0]._id);
const slot = async (kit) => (await FirstAidBox.findById(kit._id)).items.find((i) => String(i.item) === bandage());
const count = async (kit) => FirstAidBox.itemQuantity(await slot(kit));
const batches = async (kit) => (await slot(kit)).stocks.map((s) => [s.batchNumber, s.quantity]);
const move = (from, to, quantity, token = tokens.doctor) =>
  api.post(`/api/inventory/boxes/${from._id}/items/${bandage()}/transfer`).set(auth(token)).send({ to: to._id, quantity });
const ledger = async (kit) => (await StockTransaction.find({ box: kit._id, type: /^transfer/ }).sort('createdAt').lean())
  .map((t) => [t.type, t.quantityChange, t.quantityBefore, t.quantityAfter]);

/** Stop after step 1, as if the server had been switched off. */
const sendOnly = async (from, to, quantity) => {
  const user = A.byRole('doctor');
  return send({ companyId: A.company._id, boxId: from._id, user }, await FirstAidBox.findById(to._id), { itemId: bandage(), quantity });
};

before(async () => {
  api = await start();
  A = await seedCompany('ACME');
  B = await seedCompany('BETA');
  for (const [name, user] of Object.entries({
    doctor: A.byRole('doctor'), manager: A.byRole('manager', 0), employee: A.byRole('employee'), other: B.byRole('doctor')
  })) tokens[name] = await login(api, user);
});
after(stop);

describe('Moving stock between kits', () => {
  test('moves the units that expire first, with their batch details', async () => {
    const [from, to] = [await kitWith([[3, 300], [2, 40]]), await kitWith([[1, 200]])];
    const res = await move(from, to, 4);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, `Moved 4 unit(s) of Bandage ACME to ${to.boxId}`);
    assert.equal(res.body.data.outgoing, undefined);
    assert.deepEqual(await batches(from), [['B300', 1]]);
    assert.deepEqual(await batches(to), [['B200', 1], ['B40', 2], ['B300', 2]]);
    const arrived = (await slot(to)).stocks[1];
    assert.equal(arrived.supplier, 'Acme');
    assert.ok(Math.abs(arrived.expiryDate - (Date.now() + 40 * DAY)) < 60000);
    assert.deepEqual(await ledger(from), [['transfer_out', -4, 5, 1]]);
    assert.deepEqual(await ledger(to), [['transfer_in', 4, 1, 5]]);
    assert.equal((await FirstAidBox.findById(from._id)).outgoing.length, 0);
  });

  test('never moves expired units or more than there are', async () => {
    const [from, to] = [await kitWith([[2, 100]]), await kitWith()];
    await FirstAidBox.updateOne({ _id: from._id, 'items.item': bandage() }, { $push: { 'items.$.stocks': { batchNumber: 'OLD', quantity: 5, expiryDate: new Date(Date.now() - DAY) } } });
    assert.equal((await move(from, to, 3)).status, 409);
    assert.equal((await move(from, to, 2)).status, 200);
    assert.deepEqual([await batches(from), await count(to)], [[['OLD', 5]], 2]);
  });

  test('checks the request and both kits', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    const admin = await kitWith([[5, 100]], { department: A.admin });
    const foreign = await api.post('/api/inventory/boxes').set(auth(tokens.other)).send({ boxId: 'F-1', location: 'Hall', department: String(B.prod._id) });
    assert.equal((await move(from, from, 1)).status, 400);
    assert.equal((await move(from, { _id: 'x' }, 1)).status, 400);
    for (const quantity of [0, -1, 1.5, 'x']) assert.equal((await move(from, to, quantity)).status, 400);
    assert.equal((await move(from, foreign.body.data, 1)).status, 404, 'another company');
    assert.equal((await move(from, admin, 1, tokens.manager)).status, 403, 'into another department');
    assert.equal((await move(admin, from, 1, tokens.manager)).status, 403, 'out of another department');
    assert.equal((await move(from, to, 1, tokens.employee)).status, 403);
    assert.equal((await move(from, to, 1, tokens.manager)).status, 200);
    await api.delete(`/api/inventory/boxes/${to._id}/items/${bandage()}`).set(auth(tokens.doctor)).send({});
    assert.equal((await move(from, to, 1)).status, 400, 'the other kit does not hold this item');
    assert.deepEqual([await count(from), await count(admin)], [4, 5]);
  });

  test('many moves back and forth at the same time lose nothing', async () => {
    const kits = [await kitWith([[10, 100]]), await kitWith([[10, 200]])];
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => move(kits[i % 2], kits[(i + 1) % 2], 1 + (i % 3))));
    assert.ok(results.some((r) => r.status === 200));
    await finishOpenTransfers(LATER()); // whatever ran out of retries
    assert.equal(await count(kits[0]) + await count(kits[1]), 20);
    for (const kit of kits) {
      const change = (await ledger(kit)).reduce((sum, [, units]) => sum + units, 0);
      assert.equal(10 + change, await count(kit), 'the ledger agrees with the kit');
    }
  });

  test('a move is not use, so it does not change the forecast', async () => {
    const [from, to] = [await kitWith([[9, 300]]), await kitWith()];
    await move(from, to, 4);
    const plan = await restockPlan(A.company._id, { now: LATER() });
    assert.ok(plan.suggestions.every((s) => s.usedPerMonth === 0));
  });
});

describe('When the server stops halfway', () => {
  test('after taking the units out: they arrive later, once', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    await sendOnly(from, to, 3);
    assert.deepEqual([await count(from), await count(to)], [2, 0]);
    await finishOpenTransfers();
    assert.equal(await count(to), 0, 'the request may still be running, so it waits a minute');
    await finishOpenTransfers(LATER());
    await finishOpenTransfers(LATER());
    assert.deepEqual([await count(from), await count(to)], [2, 3]);
    const [entry] = await StockTransaction.find({ box: to._id, type: 'transfer_in' }).lean();
    assert.equal(entry.performedByName, 'Doc Holliday');
  });

  test('after delivering: nothing arrives twice', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    const { source, note } = await sendOnly(from, to, 3);
    await deliver(source, note);
    assert.equal((await FirstAidBox.findById(from._id)).outgoing.length, 1, 'the note is still there');
    await finishOpenTransfers(LATER());
    assert.deepEqual([await count(from), await count(to)], [2, 3]);
    assert.equal((await FirstAidBox.findById(from._id)).outgoing.length, 0);
    assert.equal((await ledger(to)).length, 1);
  });

  test('several servers helping at once deliver it once', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    await sendOnly(from, to, 3);
    await Promise.all(Array.from({ length: 5 }, () => finishOpenTransfers(LATER())));
    assert.deepEqual([await count(from), await count(to)], [2, 3]);
  });

  test('the other kit was retired meanwhile: the units come back, once', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    await sendOnly(from, to, 3);
    await api.delete(`/api/inventory/boxes/${to._id}`).set(auth(tokens.doctor)).send({});
    await Promise.all(Array.from({ length: 4 }, () => finishOpenTransfers(LATER())));
    assert.deepEqual([await count(from), await count(to)], [5, 0]);
    assert.deepEqual(await ledger(from), [['transfer_out', -3, 5, 2], ['transfer_in', 3, 2, 5]]);
  });

  test('a no stays a no, even if the kit holds the item again a moment later', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    const url = `/api/inventory/boxes/${to._id}/items`;
    const { source, note } = await sendOnly(from, to, 3);
    await api.delete(`${url}/${bandage()}`).set(auth(tokens.doctor)).send({});
    assert.equal(await deliver(source, note), 'refused');
    await api.post(url).set(auth(tokens.doctor)).send({ itemId: bandage(), requiredQty: 1 });
    assert.equal(await settle(source, note), 'returned');
    assert.deepEqual([await count(from), await count(to)], [5, 0]);
  });

  test('the item was removed from the source as well: it is added again', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    await sendOnly(from, to, 3);
    await api.delete(`/api/inventory/boxes/${from._id}/items/${bandage()}`).set(auth(tokens.doctor)).send({});
    await api.delete(`/api/inventory/boxes/${to._id}`).set(auth(tokens.doctor)).send({});
    await finishOpenTransfers(LATER());
    assert.equal(await count(from), 3);
  });

  test('the database fails between the steps: the answer says that the units are on their way', async () => {
    const [from, to] = [await kitWith([[5, 100]]), await kitWith()];
    const save = FirstAidBox.prototype.save;
    mock.method(console, 'error', () => {});
    const broken = mock.method(FirstAidBox.prototype, 'save', function (...args) {
      if (String(this._id) === String(to._id)) throw new Error('connection lost');
      return save.apply(this, args);
    });
    const res = await move(from, to, 3);
    broken.mock.restore();
    mock.restoreAll();
    assert.equal(res.status, 200);
    assert.match(res.body.message, /will show up in T-\d+ within/);
    assert.deepEqual([await count(from), await count(to)], [2, 0]);
    await finishOpenTransfers(LATER());
    assert.equal(await count(to), 3);
  });
});
