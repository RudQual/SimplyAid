/**
 * Demand forecasting for supplies. Pure functions: no database, no clock.
 *
 * A `series` is the number of units used on each day, oldest first. First aid supplies are used
 * rarely (0, 0, 0, 2, 0, ...), so a forecast is a rate, "0.1 a day", not "2 on Tuesday".
 */
const sum = (list) => list.reduce((a, b) => a + b, 0);
const mean = (list) => (list.length ? sum(list) / list.length : 0);

/** The plain average of the last 4 weeks. Everything else has to beat this. */
const movingAverage = (series, window = 28) => mean(series.slice(-window));

/** An average in which recent days count more. `alpha` is the weight of the newest day. */
const exponentialSmoothing = (series, alpha = 0.05) => {
  const start = Math.min(14, series.length);
  return series.slice(start).reduce((level, used) => level + alpha * (used - level), mean(series.slice(0, start)));
};

/**
 * Croston's method, for things used rarely: estimates "how many at a time" and "how many days
 * between uses" separately, then divides. The last factor is the Syntetos-Boylan correction,
 * because the original is known to come out too high.
 */
const croston = (series, alpha = 0.1) => {
  let size = null;
  let gap = null;
  let daysSinceUse = 0;
  series.forEach((used) => {
    daysSinceUse += 1;
    if (!used) return;
    size = size === null ? used : size + alpha * (used - size);
    gap = gap === null ? daysSinceUse : gap + alpha * (daysSinceUse - gap);
    daysSinceUse = 0;
  });
  return size === null ? 0 : (1 - alpha / 2) * (size / gap);
};

const METHODS = {
  moving_average: movingAverage,
  exponential_smoothing: exponentialSmoothing,
  croston
};
const BASELINE = 'moving_average';
const MIN_HISTORY = 28; // days needed before the first test forecast
const HORIZON = 14;     // each test forecast covers the next 14 days

/**
 * Test a method on the past: stand at day 28, forecast the next 14 days using only what was known
 * then, compare with what happened, move 7 days on, repeat. Returns the forecast errors in units.
 */
const backtest = (series, method) => {
  const errors = [];
  for (let day = MIN_HISTORY; day + HORIZON <= series.length; day += 7) {
    const forecast = method(series.slice(0, day)) * HORIZON;
    errors.push(forecast - sum(series.slice(day, day + HORIZON)));
  }
  return errors;
};

/** A cleverer method has to beat the plain average by 5%; otherwise the difference is probably luck. */
const pickBest = (results) => {
  const baseline = results.find((r) => r.name === BASELINE);
  const best = results.reduce((a, b) => (b.error < a.error ? b : a));
  return best.error < baseline.error * 0.95 ? best.name : BASELINE;
};

/**
 * Compare all methods on every item's history and pick one.
 *
 * Errors are squared (RMSE) on purpose. With plain absolute errors, "nobody will ever use this"
 * wins for rarely used items, because most days it is right.
 */
const chooseMethod = (seriesList) => {
  const results = Object.entries(METHODS).map(([name, method]) => {
    const errors = seriesList.flatMap((series) => backtest(series, method));
    return { name, tests: errors.length, error: errors.length ? Math.sqrt(mean(errors.map((e) => e * e))) : null };
  });
  if (!results[0].tests) return { name: BASELINE, tested: false, results };
  return { name: pickBest(results), tested: true, results };
};

/**
 * Split an item's daily rate over the kits that hold it, by what each kit used. Every kit counts
 * as having used 2 extra units: a kit with no history yet is then low, but not "never used".
 */
const splitRate = (rate, usedPerKit) => {
  const total = sum(usedPerKit) + 2 * usedPerKit.length;
  return usedPerKit.map((used) => (rate * (used + 2)) / total);
};

/**
 * Play the coming days forward for one item in one kit, using the earliest-expiring batch first.
 * `batches`: [{ quantity, expiresIn }] with expiresIn in days (Infinity = never).
 */
const projectStock = ({ batches, rate, required, days }) => {
  const stock = batches.filter((b) => b.quantity > 0 && b.expiresIn > 0)
    .map((b) => ({ ...b })).sort((a, b) => a.expiresIn - b.expiresIn);
  const levels = [];
  const unmet = [];
  let belowMinimumIn = null;
  let wasted = 0;

  for (let day = 0; day <= days; day += 1) {
    while (stock.length && stock[0].expiresIn <= day) wasted += stock.shift().quantity;
    let need = day === 0 ? 0 : rate;
    while (need > 0 && stock.length) {
      const used = Math.min(need, stock[0].quantity);
      stock[0].quantity -= used;
      need -= used;
      if (stock[0].quantity <= 1e-9) stock.shift();
    }
    const level = sum(stock.map((b) => b.quantity));
    levels.push(level);
    unmet.push(need);
    // Use is a fraction per day, so wait until a whole unit is expected to be missing
    if (belowMinimumIn === null && required - level >= 1 - 1e-6) belowMinimumIn = day;
  }
  return { levels, unmet, belowMinimumIn, wasted };
};

/** Extra units against bad luck: enough in about 95% of cases if use is random (Poisson). */
const safetyStock = (rate, days) => 1.65 * Math.sqrt(rate * days);

const REVIEW_DAYS = 7; // someone looks at the plan about once a week

/**
 * Decide whether to order one item for one kit, and how much. Returns null when nothing is needed.
 * An order arrives after `leadDays` and should then last for `coverDays`.
 */
const suggestOrder = ({ batches, rate, required, leadDays, coverDays, shelfLifeDays = Infinity }) => {
  // Never buy more than can be used before the new batch expires
  const cover = Math.min(coverDays, shelfLifeDays);
  const end = leadDays + cover;
  const plan = projectStock({ batches, rate, required, days: end });
  if (plan.belowMinimumIn === null || plan.belowMinimumIn > leadDays + REVIEW_DAYS) return null;

  const missedLater = sum(plan.unmet.slice(leadDays + 1));
  const quantity = Math.ceil(required + safetyStock(rate, end) + missedLater - plan.levels[end] - 1e-6);
  if (quantity <= 0) return null;
  let urgency = 'plan';
  if (plan.belowMinimumIn === 0) urgency = 'now';
  else if (plan.belowMinimumIn <= leadDays) urgency = 'soon';
  return { quantity, urgency, belowMinimumIn: plan.belowMinimumIn, expiringUnused: Math.round(plan.wasted) };
};

/** Take units out the way a transfer does: earliest expiry first, nothing expired. */
const takeUnits = (batches, units) => {
  let missing = units;
  const taken = [];
  const left = [...batches].sort((a, b) => a.expiresIn - b.expiresIn).map((b) => {
    const take = b.expiresIn > 0 ? Math.min(missing, b.quantity) : 0;
    missing -= take;
    if (take) taken.push({ ...b, quantity: take });
    return { ...b, quantity: b.quantity - take };
  });
  return { taken, left: left.filter((b) => b.quantity > 0) };
};

/**
 * How many units a kit can give away and still have everything it needs until a later order
 * would arrive and run out. Giving more never helps, so the limit can be found by halving.
 */
const spareUnits = ({ batches, rate, required, leadDays, coverDays }) => {
  const days = leadDays + coverDays;
  const fine = (units) => {
    const plan = projectStock({ batches: takeUnits(batches, units).left, rate, required, days });
    return plan.belowMinimumIn === null && plan.levels[days] >= required + safetyStock(rate, days) - 1e-6;
  };
  if (!fine(0)) return 0;
  let low = 0;
  let high = sum(batches.filter((b) => b.expiresIn > 0).map((b) => b.quantity));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fine(middle)) low = middle; else high = middle - 1;
  }
  return low;
};

const MAX_GIVERS = 2; // nobody wants to collect one bandage each from five kits

/**
 * Before buying: which kits can give what is missing? `givers`: [{ batches, rate, required, ... }].
 * A move only counts if it makes the order smaller, so units that would expire too soon to be of
 * use are not carried around. Changes the givers' batches, so nothing is promised twice.
 */
const planMoves = ({ need, givers, leadDays, coverDays }) => {
  const settings = { ...need, leadDays, coverDays };
  let { batches } = need;
  let buy = need.quantity;
  const moves = [];
  const offers = givers.map((giver) => ({ giver, spare: spareUnits({ ...giver, leadDays, coverDays }) }))
    .filter((o) => o.spare > 0).sort((a, b) => b.spare - a.spare);
  for (const { giver, spare } of offers) {
    if (!buy || moves.length === MAX_GIVERS) break;
    const units = Math.min(spare, buy);
    const { taken, left } = takeUnits(giver.batches, units);
    const order = suggestOrder({ ...settings, batches: [...batches, ...taken] });
    const still = order ? order.quantity : 0;
    if (still < buy) {
      moves.push({ giver, quantity: units });
      batches = [...batches, ...taken];
      giver.batches = left;
      buy = still;
    }
  }
  return { moves, buy };
};

module.exports = {
  METHODS, MIN_HISTORY, HORIZON, movingAverage, exponentialSmoothing, croston, backtest, pickBest, chooseMethod,
  splitRate, projectStock, safetyStock, suggestOrder, takeUnits, spareUnits, planMoves
};
