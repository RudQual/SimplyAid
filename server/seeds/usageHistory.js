/**
 * Four months of made-up usage for the demo company, so forecasts have something to work with.
 * Returns ledger rows that add up: every kit ends with exactly the stock it holds today.
 */
const DAY = 86400000;
const HISTORY_DAYS = 125;

// Units used per year in a class B kit, in a department with average risk
const YEARLY_USE = { dressing: 22, bandage: 16, antiseptic: 9, medicine: 14, equipment: 0, other: 0 };
const RISK = { PROD: 2.2, MAINT: 1.8, STORE: 1.3, LOG: 1.4, QC: 0.6, SAFETY: 0.7, ADMIN: 0.3, HR: 0.2 };

const buildLedger = ({ boxes, items, departmentCode, companyId, rand, now = Date.now() }) => {
  const byId = new Map(items.map((i) => [String(i._id), i]));
  const ledger = [];
  boxes.forEach((box) => box.items.forEach((slot) => {
    const item = byId.get(String(slot.item));
    const events = slot.stocks.map((s) => ({
      at: new Date(s.addedAt).getTime(), type: 'restock', change: s.quantity, batchNumber: s.batchNumber, expiryDate: s.expiryDate, reason: 'Restock'
    }));
    const perDay = (YEARLY_USE[item.category] * (RISK[departmentCode(box)] || 1)) / 365;
    let used = 0;
    for (let day = HISTORY_DAYS - 1; day > 0; day -= 1) {
      const weekend = [0, 6].includes(new Date(now - day * DAY).getUTCDay());
      if (rand() < perDay * (weekend ? 0.3 : 1.28) / 1.5) {
        const quantity = 1 + Number(rand() < 0.5);
        used += quantity;
        events.push({ at: now - day * DAY + Math.floor(rand() * 0.9 * DAY), type: 'dispense', change: -quantity, reason: 'First aid use' });
      }
    }
    // Everything that was used came from an older batch that is gone now
    if (used) events.push({ at: now - HISTORY_DAYS * DAY, type: 'restock', change: used, batchNumber: 'OLD-STOCK', reason: 'Opening stock' });

    let level = 0;
    events.sort((a, b) => a.at - b.at).forEach((e) => {
      ledger.push({
        company: companyId, box: box._id, boxCode: box.boxId, item: slot.item, itemName: item.name,
        type: e.type, quantityChange: e.change, quantityBefore: level, quantityAfter: level + e.change, shortfall: 0,
        batchNumber: e.batchNumber, expiryDate: e.expiryDate, reason: e.reason, performedByName: 'Seed data', createdAt: new Date(e.at)
      });
      level += e.change;
    });
  }));
  return ledger;
};

module.exports = { buildLedger, HISTORY_DAYS };
