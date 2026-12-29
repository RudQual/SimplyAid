const { Types } = require('mongoose');
const { test, before, after, afterEach, describe, mock } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, seedCompany, login, auth, DAY } = require('./helpers');
const FirstAidBox = require('../models/FirstAidBox');
const StockTransaction = require('../models/StockTransaction');
const { publish, publishWaiting, check, seal } = require('../services/ledgerService');

let api;
let A;
let token;
let number = 0;
const expiryDate = new Date(Date.now() + 200 * DAY).toISOString();

const newKit = async () => {
  number += 1;
  const res = await api.post('/api/inventory/boxes').set(auth(token)).send({ boxId: `L-${number}`, location: 'Hall', department: String(A.prod._id), classType: 'B' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
};
const url = (kit, action = '') => `/api/inventory/boxes/${kit._id}/items/${A.items[0]._id}${action}`;
const restock = (kit, quantity) => api.post(url(kit, '/restock')).set(auth(token)).send({ quantity, expiryDate });
const use = (kit, quantity) => api.post(url(kit, '/dispense')).set(auth(token)).send({ quantity });
const load = (kit) => FirstAidBox.findById(kit._id);
const count = async (kit) => FirstAidBox.itemQuantity((await load(kit)).items.find((i) => String(i.item) === String(A.items[0]._id)));
const lines = async (kit) => (await StockTransaction.find({ box: kit._id }).sort('createdAt').lean()).map((t) => t.quantityChange);
/** The ledger can't be written, as if the server stopped right after saving the kit. */
const ledgerIsDown = () => {
  mock.method(console, 'error', () => {});
  return mock.method(StockTransaction.collection, 'insertMany', async () => { throw new Error('connection lost'); });
};

before(async () => {
  api = await start();
  A = await seedCompany('ACME');
  token = await login(api, A.byRole('doctor'));
});
after(stop);
afterEach(() => mock.restoreAll());

describe('A stock change and its history line', () => {
  test('normally the line is in the history at once and nothing waits', async () => {
    const kit = await newKit();
    const res = await restock(kit, 5);
    assert.equal(res.body.data.unrecorded, undefined);
    assert.deepEqual(await lines(kit), [5]);
    assert.equal((await load(kit)).unrecorded.length, 0);
  });

  test('stopped between the two writes: the line is added later, once, with its own time and name', async () => {
    const kit = await newKit();
    ledgerIsDown();
    const res = await restock(kit, 5);
    mock.restoreAll();
    assert.equal(res.status, 200, 'the stock did change');
    assert.deepEqual([await count(kit), await lines(kit)], [5, []]);
    const [waiting] = (await load(kit)).unrecorded;

    await publishWaiting();
    await publishWaiting();
    const [line, ...others] = await StockTransaction.find({ box: kit._id }).lean();
    assert.equal(others.length, 0);
    assert.equal(line.performedByName, 'Doc Holliday');
    assert.equal(line.boxCode, kit.boxId);
    assert.equal(+line.createdAt, +waiting.createdAt);
    assert.equal((await load(kit)).unrecorded.length, 0);
  });

  test('the next change to the kit also delivers what was left behind', async () => {
    const kit = await newKit();
    ledgerIsDown();
    await restock(kit, 5);
    await use(kit, 2);
    mock.restoreAll();
    await use(kit, 1);
    assert.deepEqual([await count(kit), await lines(kit)], [2, [5, -2, -1]]);
  });

  test('copied but not taken off the kit: it is not added twice', async () => {
    const kit = await newKit();
    mock.method(console, 'error', () => {});
    const update = FirstAidBox.updateOne;
    mock.method(FirstAidBox, 'updateOne', function (filter, change, ...rest) {
      if (change.$pull && change.$pull.unrecorded) throw new Error('connection lost');
      return update.call(this, filter, change, ...rest);
    });
    await restock(kit, 5);
    mock.restoreAll();
    assert.equal((await load(kit)).unrecorded.length, 1);
    await publishWaiting();
    assert.deepEqual(await lines(kit), [5]);
    assert.equal((await load(kit)).unrecorded.length, 0);
  });

  test('several servers copying the same lines at once add them once', async () => {
    const kit = await newKit();
    ledgerIsDown();
    for (const units of [1, 2, 3]) await restock(kit, units);
    mock.restoreAll();
    await Promise.all(Array.from({ length: 6 }, async () => publish(await load(kit))));
    assert.deepEqual(await lines(kit), [1, 2, 3]);
    assert.equal((await load(kit)).unrecorded.length, 0);
  });

  test('copying during a stock change neither blocks it nor loses its line', async () => {
    const kit = await newKit();
    await restock(kit, 20);
    const uses = Promise.all(Array.from({ length: 8 }, () => use(kit, 1)));
    for (let i = 0; i < 10; i += 1) await publishWaiting();
    const done = (await uses).filter((r) => r.status === 200).length;
    await publishWaiting();
    assert.equal(await count(kit), 20 - done);
    assert.deepEqual(await lines(kit), [20, ...Array(done).fill(-1)]);
  });

  test('a line that the history would refuse stops the stock change too', async () => {
    const kit = await newKit();
    await restock(kit, 5);
    const res = await api.delete(url(kit)).set(auth(token)).send({ reason: 'x'.repeat(501) });
    assert.equal(res.status, 400);
    assert.deepEqual([await count(kit), await lines(kit)], [5, [5]]);
  });

  test('a stock change that fails leaves no line', async () => {
    const kit = await newKit();
    assert.equal((await use(kit, 1)).status, 409);
    assert.deepEqual([(await load(kit)).unrecorded.length, await lines(kit)], [0, []]);
  });
});

describe('Checking a history', () => {
  const raw = StockTransaction.collection; // past the model, which refuses to change lines
  const line = (kit, seq) => raw.findOne({ box: new Types.ObjectId(kit._id), seq });
  const messages = async (kit) => (await check(kit._id)).problems.map((p) => p.message);
  /** 10 in, 3 out, 2 out, 4 in: 9 units and four lines. */
  const used = async () => {
    const kit = await newKit();
    await restock(kit, 10);
    await use(kit, 3);
    await use(kit, 2);
    await restock(kit, 4);
    return kit;
  };

  test('an honest history passes, whatever happened to the kit', async () => {
    const [kit, other] = [await used(), await newKit()];
    await api.post(url(kit, '/transfer')).set(auth(token)).send({ to: other._id, quantity: 2, reason: '  tidy up  ' });
    const [batch] = (await load(kit)).items.find((i) => String(i.item) === String(A.items[0]._id)).stocks;
    await api.post(url(kit, '/adjust')).set(auth(token)).send({ stockId: batch._id, quantity: 1, reason: 'counted' });
    await api.delete(url(kit)).set(auth(token)).send({});
    await api.post(`/api/inventory/boxes/${kit._id}/items`).set(auth(token)).send({ itemId: A.items[0]._id, requiredQty: 1 });
    await restock(kit, 3);
    await api.delete(`/api/inventory/boxes/${kit._id}`).set(auth(token)).send({});
    const { ok, lines: total, problems } = await check(kit._id);
    assert.deepEqual([ok, total, problems], [true, 10, []]);
    assert.deepEqual(await messages(other), []);
    assert.deepEqual(await messages(await newKit()), [], 'a kit without history');
  });

  test('changes at the same time get one number each', async () => {
    const kit = await newKit();
    await restock(kit, 30);
    const done = (await Promise.all(Array.from({ length: 10 }, () => use(kit, 1)))).filter((r) => r.status === 200).length;
    const result = await check(kit._id);
    assert.deepEqual([result.ok, result.lines], [true, done + 1]);
  });

  test('finds a changed line, in every field that matters', async () => {
    const changes = { quantityChange: -1, quantityAfter: 9, reason: 'nothing to see', performedByName: 'Somebody Else', createdAt: new Date(0), shortfall: 1, batchNumber: 'X' };
    const kit = await used();
    const original = await line(kit, 2);
    for (const [field, value] of Object.entries(changes)) {
      await raw.updateOne({ _id: original._id }, { $set: { [field]: value } });
      assert.deepEqual(await messages(kit), ['Line 2 was changed (Bandage ACME)'], field);
      await raw.replaceOne({ _id: original._id }, original);
    }
    assert.deepEqual(await messages(kit), []);
  });

  test('finds deleted lines at the start, in the middle and at the end', async () => {
    for (const [gone, message] of [[[1], 'Line 1 is missing'], [[2, 3], 'Lines 2 to 3 are missing'], [[4], 'Line 4 is missing'], [[1, 2, 3, 4], 'Lines 1 to 4 are missing']]) {
      const kit = await used();
      await raw.deleteMany({ box: new Types.ObjectId(kit._id), seq: { $in: gone } });
      assert.deepEqual(await messages(kit), [message]);
    }
  });

  test('finds a line that was replaced by one with a valid seal of its own', async () => {
    for (const [seq, message] of [[2, 'Line 2 or 3 was replaced'], [4, 'Line 4 was replaced']]) {
      const kit = await used();
      const forged = { ...await line(kit, seq), reason: 'forged' };
      await raw.replaceOne({ _id: forged._id }, { ...forged, hash: seal(forged) });
      assert.deepEqual(await messages(kit), [message]);
    }
  });

  test('finds stock that was changed without a line', async () => {
    const kit = await used();
    await FirstAidBox.updateOne({ _id: kit._id, 'items.item': A.items[0]._id }, { $inc: { 'items.$.stocks.0.quantity': 5 } });
    assert.deepEqual(await messages(kit), ['The kit holds 14 Bandage ACME, but its history ends with 9']);
    await use(kit, 1);
    assert.deepEqual(await messages(kit), ['Bandage ACME went from 9 to 14 without a line, before line 5']);
  });

  test('finds lines that were added from outside', async () => {
    for (const seq of [undefined, 5]) {
      const kit = await used();
      const { _id, seq: _, ...copy } = await line(kit, 4);
      await raw.insertOne({ ...copy, createdAt: new Date(), ...(seq ? { seq } : {}) });
      assert.deepEqual(await messages(kit), ['Lines were added that the app did not write']);
    }
  });

  test('lines from before sealing began are counted, not blamed', async () => {
    const kit = await newKit();
    await raw.insertOne({ company: A.company._id, box: new Types.ObjectId(kit._id), item: A.items[0]._id, type: 'restock', quantityChange: 0, quantityBefore: 0, quantityAfter: 0, createdAt: new Date(Date.now() - DAY) });
    await restock(kit, 5);
    const { ok, lines: total, older } = await check(kit._id);
    assert.deepEqual([ok, total, older], [true, 1, 1]);
  });

  test('is open to managers, closed to employees and other companies, and hides the seals in the kit', async () => {
    const kit = await used();
    const path = `/api/inventory/boxes/${kit._id}/history-check`;
    const B = await seedCompany('BETA');
    const answer = async (user) => api.get(path).set(auth(await login(api, user)));
    assert.equal((await answer(A.byRole('manager'))).body.data.lines, 4);
    assert.equal((await answer(A.byRole('employee'))).status, 403);
    assert.equal((await answer(B.byRole('admin'))).status, 404);
    assert.equal((await api.get(`/api/inventory/boxes/${kit._id}`).set(auth(token))).body.data.chain, undefined);
  });

  test('the daily run tells administrators once', async () => {
    const { runCompanyChecks } = require('../services/monitoringService');
    const Notification = require('../models/Notification');
    const kit = await used();
    const alerts = () => Notification.find({ relatedId: kit._id, title: /doesn't add up/ }).lean();
    await runCompanyChecks(A.company._id);
    assert.equal((await alerts()).length, 0);
    await raw.updateOne({ _id: (await line(kit, 2))._id }, { $set: { quantityChange: -1 } });
    await runCompanyChecks(A.company._id);
    await runCompanyChecks(A.company._id);
    const [alert, ...others] = await alerts();
    assert.equal(others.length, 0);
    assert.equal(String(alert.recipient), String(A.byRole('admin')._id));
    assert.match(alert.message, /Line 2 was changed/);
  });
});
