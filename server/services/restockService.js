const mongoose = require('mongoose');
const FirstAidBox = require('../models/FirstAidBox');
const StockTransaction = require('../models/StockTransaction');
const { DAY_MS } = require('../config/constants');
const { METHODS, MIN_HISTORY, chooseMethod, splitRate, suggestOrder, planMoves } = require('../utils/forecast');

const MAX_HISTORY_DAYS = 180;
const URGENCY = ['now', 'soon', 'plan'];
const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * Units used per kit, item and day, read from the stock ledger.
 * Counts the shortfall too: if 5 were needed and 2 were there, the demand was 5.
 */
const usageHistory = async (companyId, boxIds, now) => {
  const company = toObjectId(companyId);
  const first = await StockTransaction.findOne({ company }).sort('createdAt').select('createdAt').lean();
  const days = first ? Math.min(MAX_HISTORY_DAYS, Math.floor((now - first.createdAt) / DAY_MS)) : 0;
  if (days <= 0) return { days: 0, rows: [] };

  const rows = await StockTransaction.aggregate([
    { $match: { company, box: { $in: boxIds }, type: 'dispense', createdAt: { $gt: new Date(now - days * DAY_MS), $lte: now } } },
    { $group: {
      _id: { box: '$box', item: '$item', daysAgo: { $floor: { $divide: [{ $subtract: [now, '$createdAt'] }, DAY_MS] } } },
      used: { $sum: { $add: [{ $multiply: ['$quantityChange', -1] }, { $ifNull: ['$shortfall', 0] }] } }
    } }
  ]);
  return { days, rows: rows.map((r) => ({ box: String(r._id.box), item: String(r._id.item), daysAgo: r._id.daysAgo, used: r.used })) };
};

/** What to order, for which kit, and by when. */
const restockPlan = async (companyId, { departmentId, leadDays = 7, coverDays = 30, now = new Date() } = {}) => {
  const boxes = await FirstAidBox.find({ company: companyId, isActive: true })
    .select('boxId location department items')
    .populate('department', 'name').populate('items.item', 'name category unit isMandatory defaultShelfLifeDays requiresExpiryTracking isActive').lean();
  const history = await usageHistory(companyId, boxes.map((b) => b._id), now);

  // One daily series per item for the whole company: a single kit has too little history
  const items = new Map();
  boxes.forEach((box) => box.items.forEach((slot) => {
    if (!slot.item || slot.item.isActive === false) return;
    const id = String(slot.item._id);
    if (!items.has(id)) items.set(id, { item: slot.item, series: new Array(history.days).fill(0), slots: [] });
    items.get(id).slots.push({ box, slot, used: 0 });
  }));
  history.rows.forEach((row) => {
    const entry = items.get(row.item);
    const target = entry && entry.slots.find((s) => String(s.box._id) === row.box);
    if (!target) return;
    entry.series[history.days - 1 - row.daysAgo] += row.used;
    target.used += row.used;
  });

  const enoughHistory = history.days >= MIN_HISTORY;
  const method = chooseMethod([...items.values()].map((e) => e.series).filter((s) => s.some(Boolean)));

  const suggestions = [];
  const givers = new Map(); // item -> kits that need nothing, so may have some to spare
  items.forEach(({ item, series, slots }) => {
    // Without enough history we only fill kits up to the required quantity
    const itemRate = enoughHistory ? METHODS[method.name](series) : 0;
    const rates = splitRate(itemRate, slots.map((s) => s.used));
    slots.forEach(({ box, slot }, i) => {
      if (departmentId && String(box.department && box.department._id) !== String(departmentId)) return;
      const batches = (slot.stocks || []).map((s) => ({
        quantity: s.quantity || 0,
        expiresIn: s.expiryDate ? (new Date(s.expiryDate) - now) / DAY_MS : Infinity
      }));
      const kit = { _id: box._id, boxId: box.boxId, location: box.location, department: box.department && box.department.name };
      const need = {
        batches, rate: rates[i], required: slot.requiredQty || 0,
        shelfLifeDays: item.requiresExpiryTracking && item.defaultShelfLifeDays ? item.defaultShelfLifeDays : Infinity
      };
      const order = suggestOrder({ ...need, leadDays, coverDays });
      if (!order) {
        givers.set(String(item._id), [...(givers.get(String(item._id)) || []), { ...need, kit }]);
        return;
      }
      suggestions.push({
        ...order,
        need: { ...need, quantity: order.quantity },
        item: { _id: item._id, name: item.name, category: item.category, unit: item.unit, isMandatory: item.isMandatory },
        kit,
        usable: batches.filter((b) => b.expiresIn > 0).reduce((s, b) => s + b.quantity, 0),
        required: slot.requiredQty || 0,
        usedPerMonth: Math.round(rates[i] * 30 * 10) / 10
      });
    });
  });
  suggestions.sort((a, b) => URGENCY.indexOf(a.urgency) - URGENCY.indexOf(b.urgency)
    || Number(b.item.isMandatory) - Number(a.item.isMandatory)
    || a.belowMinimumIn - b.belowMinimumIn || a.item.name.localeCompare(b.item.name));

  // Most urgent first, so they get what other kits can spare. `buy` is what is left to order.
  suggestions.forEach((s) => {
    const { moves, buy } = planMoves({ need: s.need, givers: givers.get(String(s.item._id)) || [], leadDays, coverDays });
    s.moves = moves.map(({ giver, quantity }) => ({ from: giver.kit, quantity }));
    s.buy = buy;
    delete s.need;
  });

  const purchase = new Map();
  suggestions.filter((s) => s.buy > 0).forEach((s) => {
    const key = String(s.item._id);
    const row = purchase.get(key) || { item: s.item, quantity: 0, kits: 0, urgency: 'plan' };
    row.quantity += s.buy;
    row.kits += 1;
    if (URGENCY.indexOf(s.urgency) < URGENCY.indexOf(row.urgency)) row.urgency = s.urgency;
    purchase.set(key, row);
  });

  return {
    leadDays, coverDays, historyDays: history.days, enoughHistory, method,
    summary: Object.fromEntries(URGENCY.map((u) => [u, suggestions.filter((s) => s.urgency === u).length])),
    suggestions,
    purchaseList: [...purchase.values()].sort((a, b) => URGENCY.indexOf(a.urgency) - URGENCY.indexOf(b.urgency) || a.item.name.localeCompare(b.item.name))
  };
};

module.exports = { restockPlan };
