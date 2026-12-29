const { test, before, after, afterEach, describe, mock } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, seedCompany, login, auth, DAY } = require('./helpers');
const FirstAidBox = require('../models/FirstAidBox');
const StockTransaction = require('../models/StockTransaction');
const { publish, publishWaiting } = require('../services/ledgerService');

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
