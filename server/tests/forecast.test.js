const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../utils/forecast');
const { buildLedger } = require('../seeds/usageHistory');

const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not close to ${b}`);
const constant = (value, days) => new Array(days).fill(value);
const everyNth = (n, size, days) => Array.from({ length: days }, (_, i) => ((i + 1) % n === 0 ? size : 0));

describe('Forecast methods', () => {
  test('all agree when the same amount is used every day', () => {
    near(f.movingAverage(constant(3, 60)), 3);
    near(f.exponentialSmoothing(constant(3, 60)), 3);
    near(f.croston(constant(3, 60)), 3 * 0.95); // the correction factor
  });

  test('the moving average only looks at the last 28 days', () => {
    near(f.movingAverage([...constant(100, 50), ...constant(1, 28)]), 1);
  });

  test('exponential smoothing moves towards recent use', () => {
    const rate = f.exponentialSmoothing([...constant(0, 60), ...constant(1, 30)]);
    assert.ok(rate > 0.7 && rate < 1, String(rate));
  });

  test('croston: 2 units every 10 days is 0.2 a day', () => {
    near(f.croston(everyNth(10, 2, 100)), 0.2 * 0.95);
  });

  test('nothing used, or no history at all, gives 0', () => {
    Object.values(f.METHODS).forEach((method) => {
      assert.equal(method([]), 0);
      assert.equal(method(constant(0, 40)), 0);
    });
  });
});

describe('Choosing a method', () => {
  test('a test forecast never sees the days it is tested on', () => {
    const series = constant(1, 70);
    const seen = [];
    f.backtest(series, (past) => { seen.push(past.length); return 1; });
    assert.deepEqual(seen, [28, 35, 42, 49, 56]);
    assert.deepEqual(f.backtest(series, () => 2), constant(14, 5), 'forecast 28, used 14');
  });

  test('stays with the plain average when others are not clearly better', () => {
    const results = (other) => [{ name: 'moving_average', error: 10 }, { name: 'croston', error: other }];
    assert.equal(f.pickBest(results(9.6)), 'moving_average');
    assert.equal(f.pickBest(results(9.4)), 'croston');
    assert.equal(f.chooseMethod([constant(2, 90)]).name, 'moving_average');
  });

  test('picks a better method when there is one', () => {
    // 10 units every 40 days: the 28-day window sees either 10 or nothing
    const chosen = f.chooseMethod([everyNth(40, 10, 180), everyNth(40, 10, 175)]);
    assert.notEqual(chosen.name, 'moving_average');
    const error = (name) => chosen.results.find((r) => r.name === name).error;
    assert.ok(error(chosen.name) < error('moving_average') * 0.95);
  });

  test('with too little history it says the choice is untested', () => {
    const chosen = f.chooseMethod([constant(1, 41)]);
    assert.deepEqual([chosen.name, chosen.tested], ['moving_average', false]);
    assert.equal(f.chooseMethod([]).tested, false);
  });
});

describe('Looking ahead', () => {
  const batch = (quantity, expiresIn = Infinity) => ({ quantity, expiresIn });

  test('the rates of all kits add up to the rate of the item', () => {
    const rates = f.splitRate(0.6, [10, 0, 2]);
    near(rates.reduce((a, b) => a + b), 0.6);
    assert.ok(rates[0] > rates[2] && rates[2] > rates[1] && rates[1] > 0);
  });

  test('falls below the minimum when a whole unit is expected to be gone', () => {
    const plan = f.projectStock({ batches: [batch(12)], rate: 0.1, required: 12, days: 60 });
    assert.equal(plan.belowMinimumIn, 10);
  });

  test('uses the batch that expires first, and counts what expires unused', () => {
    const plan = f.projectStock({ batches: [batch(5, 100), batch(5, 3)], rate: 1, required: 0, days: 10 });
    assert.equal(Math.round(plan.wasted), 3, 'two days of use, then 3 of the 5 expire');
    near(plan.levels[2], 8);
    near(plan.levels[3], 4);
    assert.equal(plan.levels[10], 0);
    near(plan.unmet.reduce((a, b) => a + b), 3);
  });

  test('expired stock counts as nothing', () => {
    const plan = f.projectStock({ batches: [batch(50, -2)], rate: 0, required: 1, days: 5 });
    assert.equal(plan.belowMinimumIn, 0);
    assert.equal(plan.wasted, 0, 'already expired, so not a future loss');
  });
});

describe('Order suggestions', () => {
  const base = { rate: 0, required: 10, leadDays: 7, coverDays: 30 };
  const order = (over) => f.suggestOrder({ ...base, ...over });
  const have = (quantity, expiresIn = Infinity) => [{ quantity, expiresIn }];

  test('items nobody uses are only filled up to the minimum', () => {
    assert.equal(order({ batches: have(10) }), null);
    assert.deepEqual(order({ batches: have(4) }), { quantity: 6, urgency: 'now', belowMinimumIn: 0, expiringUnused: 0 });
  });

  test('orders before the kit falls below the minimum', () => {
    const soon = order({ batches: have(12), rate: 0.5 }); // below 10 after 6 days, delivery takes 7
    assert.equal(soon.urgency, 'soon');
    assert.equal(soon.belowMinimumIn, 6);
    // 37 days x 0.5 = 18.5 used, + 7.1 safety stock, + 10 minimum, - 12 in stock, + nothing missed
    assert.ok(soon.quantity >= 23 && soon.quantity <= 25, String(soon.quantity));
    assert.equal(order({ batches: have(16), rate: 0.5 }).urgency, 'plan');
    assert.equal(order({ batches: have(30), rate: 0.5 }), null);
  });

  test('replaces stock that is about to expire', () => {
    const o = order({ batches: have(10, 5) });
    assert.deepEqual([o.quantity, o.urgency, o.belowMinimumIn, o.expiringUnused], [10, 'soon', 5, 10]);
  });

  test('never covers more days than the shelf life', () => {
    const long = order({ batches: have(5), rate: 1, coverDays: 180 });
    const short = order({ batches: have(5), rate: 1, coverDays: 180, shelfLifeDays: 20 });
    assert.ok(short.quantity < long.quantity / 3, `${short.quantity} vs ${long.quantity}`);
  });
});

describe('Moving before buying', () => {
  const times = { leadDays: 7, coverDays: 30 };
  const kit = (required, rate, ...stock) => ({ required, rate, batches: stock.map(([quantity, expiresIn = Infinity]) => ({ quantity, expiresIn })) });
  const plan = (receiver, ...givers) => {
    const need = { ...receiver, quantity: f.suggestOrder({ ...receiver, ...times }).quantity };
    const { moves, buy } = f.planMoves({ need, givers, ...times });
    return { need: need.quantity, moves: moves.map((m) => [givers.indexOf(m.giver), m.quantity]), buy };
  };

  test('takes the units that expire first and leaves expired ones', () => {
    const { taken, left } = f.takeUnits([{ quantity: 5, expiresIn: 90 }, { quantity: 2, expiresIn: 10 }, { quantity: 4, expiresIn: -1 }], 3);
    assert.deepEqual(taken, [{ quantity: 2, expiresIn: 10 }, { quantity: 1, expiresIn: 90 }]);
    assert.deepEqual(left, [{ quantity: 4, expiresIn: -1 }, { quantity: 4, expiresIn: 90 }]);
  });

  test('a kit only gives what it can do without', () => {
    assert.equal(f.spareUnits({ ...kit(4, 0, [10]), ...times }), 6);
    assert.equal(f.spareUnits({ ...kit(4, 0, [4]), ...times }), 0);
    assert.equal(f.spareUnits({ ...kit(4, 0, [2]), ...times }), 0);
    const used = f.spareUnits({ ...kit(4, 0.2, [30]), ...times });
    assert.ok(used < 26 - 0.2 * 37 && used > 0, String(used));
    // units that expire before the end don't count as something to keep
    assert.equal(f.spareUnits({ ...kit(4, 0, [4], [3, 20]), ...times }), 3);
  });

  test('the spare amount is the largest possible one', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const giver = kit(seed % 5, (seed % 7) / 20, [seed % 13, 15 + seed], [(seed * 7) % 19, 200]);
      const all = f.spareUnits({ ...giver, ...times });
      const stillFine = (units) => {
        const after = f.projectStock({ ...giver, batches: f.takeUnits(giver.batches, units).left, days: 37 });
        return after.belowMinimumIn === null && after.levels[37] >= giver.required + f.safetyStock(giver.rate, 37) - 1e-6;
      };
      if (all) assert.ok(stillFine(all), `seed ${seed}`);
      const total = giver.batches.reduce((s, b) => s + b.quantity, 0);
      for (let more = all + 1; more <= total; more += 1) assert.ok(!stillFine(more), `seed ${seed}: ${more} would be fine too`);
    }
  });

  test('moves first and buys the rest', () => {
    assert.deepEqual(plan(kit(6, 0, [1]), kit(4, 0, [7])), { need: 5, moves: [[0, 3]], buy: 2 });
    assert.deepEqual(plan(kit(6, 0, [1]), kit(4, 0, [30])), { need: 5, moves: [[0, 5]], buy: 0 });
    assert.deepEqual(plan(kit(6, 0, [1])), { need: 5, moves: [], buy: 5 });
  });

  test('collects from two kits at most, the fullest first', () => {
    assert.deepEqual(plan(kit(9, 0), kit(1, 0, [2]), kit(1, 0, [4]), kit(1, 0, [3])), { need: 9, moves: [[1, 3], [2, 2]], buy: 4 });
  });

  test('does not carry units around that expire too soon to help', () => {
    assert.deepEqual(plan(kit(6, 0, [1]), kit(4, 0, [4], [3, 5])), { need: 5, moves: [], buy: 5 });
  });

  test('nothing is promised twice', () => {
    const giver = kit(4, 0, [7]);
    assert.equal(plan(kit(6, 0, [4]), giver).moves[0][1], 2);
    assert.equal(plan(kit(6, 0, [4]), giver).moves[0][1], 1);
    assert.deepEqual(plan(kit(6, 0, [4]), giver).moves, []);
  });
});

test('demo usage history adds up to the stock in the kit', () => {
  let state = 7;
  const rand = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  const now = Date.now();
  const stocks = [{ quantity: 4, addedAt: new Date(now - 20 * 86400000) }, { quantity: 3, addedAt: new Date(now - 90 * 86400000) }];
  const ledger = buildLedger({
    boxes: [{ _id: 'k', boxId: 'K', items: [{ item: 'i', stocks }] }], items: [{ _id: 'i', name: 'Dressing', category: 'dressing' }],
    departmentCode: () => 'PROD', companyId: 'c', rand, now
  });
  assert.ok(ledger.filter((t) => t.type === 'dispense').length > 5);
  let level = 0;
  ledger.forEach((t) => {
    assert.equal(t.quantityBefore, level);
    level += t.quantityChange;
    assert.equal(t.quantityAfter, level);
    assert.ok(level >= 0 && t.createdAt <= new Date(now));
  });
  assert.equal(level, 7);
});
