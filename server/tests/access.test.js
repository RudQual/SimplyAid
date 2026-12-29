const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, seedCompany, login, auth, PASSWORD, DAY } = require('./helpers');
const User = require('../models/User');
const QrScanLog = require('../models/QrScanLog');

let api;
let A;
let incident;
const tokens = {};
const get = async (who, url) => {
  const res = await api.get(url).set(auth(tokens[who]));
  assert.equal(res.status, 200, `${url}: ${JSON.stringify(res.body)}`);
  return res.body.data;
};

before(async () => {
  api = await start();
  A = await seedCompany('ACME');
  const unassigned = await User.create({ name: 'Nia Newmanager', email: 'nia@test.com', password: PASSWORD, role: 'manager', company: A.company._id });
  tokens.doctor = await login(api, A.byRole('doctor'));
  tokens.manager = await login(api, A.byRole('manager', 0)); // Production
  tokens.unassigned = await login(api, unassigned);

  const doctor = auth(tokens.doctor);
  const kit = (await api.post('/api/inventory/boxes').set(doctor).send({ boxId: 'P-1', location: 'Hall', department: String(A.prod._id), classType: 'B' })).body.data;
  const stocked = await api.post(`/api/inventory/boxes/${kit._id}/items/${A.items[0]._id}/restock`).set(doctor)
    .send({ quantity: 1, expiryDate: new Date(Date.now() + 5 * DAY).toISOString() });
  assert.equal(stocked.status, 200, JSON.stringify(stocked.body));
  const inspected = await api.put(`/api/inventory/boxes/${kit._id}/inspect`).set(doctor).send({ notes: 'Checked' });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  const reported = await api.post('/api/incidents').set(doctor).send({ severity: 'fatal', description: 'Hand caught in press', location: 'Hall', department: String(A.prod._id) });
  assert.equal(reported.status, 201, JSON.stringify(reported.body));
  incident = reported.body.data;
  await QrScanLog.collection.insertOne({ company: A.company._id, employee: A.byRole('employee')._id, scannedBy: A.byRole('doctor')._id, actionType: 'view', scanTime: new Date() });
});
after(stop);

describe('A manager without a department', () => {
  // The Production manager is checked too, so an empty list can't pass just because there was no data.
  for (const url of ['/api/incidents', '/api/users', '/api/users/expiring-certifications?days=365', '/api/employees/scan-history', '/api/expiry/items',
    '/api/inspections', '/api/reports/department-summary', '/api/reports/accident-register']) {
    test(`gets nothing from ${url}`, async () => {
      assert.ok((await get('manager', url)).length > 0, 'the Production manager should see something');
      assert.deepEqual(await get('unassigned', url), []);
    });
  }

  test('cannot get around it by asking for a department', async () => {
    const department = `department=${A.prod._id}`;
    for (const url of ['/api/users', '/api/expiry/items', '/api/inspections']) assert.deepEqual(await get('unassigned', `${url}?${department}`), []);
    assert.deepEqual((await get('unassigned', `/api/restock?${department}`)).suggestions, []);
    assert.ok((await get('manager', '/api/restock')).suggestions.length > 0);
  });

  test('sees no figures from other departments', async () => {
    const dashboard = await get('unassigned', '/api/dashboard');
    assert.equal(dashboard.scope, 'department');
    assert.deepEqual([dashboard.kits.total, dashboard.incidents.open, dashboard.stockByDepartment, dashboard.recentActivity], [0, 0, [], []]);
    const { summary, boxes } = await get('unassigned', '/api/compliance/company');
    assert.deepEqual([summary.totalWorkers, summary.unreportedIncidents, boxes], [0, 0, []]);
    assert.deepEqual((await get('unassigned', '/api/compliance/departments')).departments, []);
    assert.deepEqual((await get('unassigned', '/api/reports/low-stock')).rows, []);
    assert.ok((await get('manager', '/api/reports/low-stock')).rows.length > 0);
  });

  test('cannot open or change a record directly', async () => {
    const me = auth(tokens.unassigned);
    assert.equal((await api.get(`/api/incidents/${incident._id}`).set(me)).status, 404);
    assert.equal((await api.put(`/api/incidents/${incident._id}`).set(me).send({ description: 'Changed' })).status, 404);
    assert.equal((await api.get(`/api/users/${A.byRole('employee')._id}`).set(me)).status, 403);
  });
});

describe('Choosing a department', () => {
  test('a manager cannot move themselves to another department or out of their own', async () => {
    const manager = A.byRole('manager', 0);
    for (const department of [String(A.admin._id), null, '']) {
      await api.put(`/api/users/${manager._id}`).set(auth(tokens.manager)).send({ department });
      assert.equal(String((await User.findById(manager._id)).department), String(A.prod._id));
    }
  });

  test('a doctor can still assign one, and the manager then sees it', async () => {
    const nia = await User.findOne({ email: 'nia@test.com' });
    const res = await api.put(`/api/users/${nia._id}`).set(auth(tokens.doctor)).send({ department: String(A.prod._id) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await get('unassigned', '/api/incidents')).length, 1);
  });
});
