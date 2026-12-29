const crypto = require('crypto');
const mongoose = require('mongoose');
const FirstAidBox = require('../models/FirstAidBox');
const StockTransaction = require('../models/StockTransaction');

/**
 * Writes the stock history.
 *
 * A stock change and its history line belong together, but live in two collections, and the server
 * can stop between two writes. So the line is first put into the kit itself (`unrecorded`), in the
 * same save as the new quantities: both are stored, or neither. Copying it to the history can then
 * be repeated as often as needed, because the line already has its id and can't be inserted twice.
 *
 * Every line also has a number and a seal: a hash of its own content and of the seal before it. The
 * kit remembers the newest one. Changing, deleting or adding a line directly in the database breaks
 * the chain at that place, and `check` finds it. It doesn't stop somebody who can write to the
 * database and calculates every later seal again, including the one in the kit.
 */

const DUPLICATE_KEY = 11000;

/** The seal of a line. Same content, same seal, whether it comes from the kit or from the ledger. */
const seal = (line) => {
  const { model, id, label } = line.reference || {};
  const text = (v) => (v === undefined || v === null ? null : String(v));
  const time = (v) => (v ? new Date(v).getTime() : null);
  return crypto.createHash('sha256').update(JSON.stringify([
    line.previousHash, line.seq, text(line._id), text(line.company), text(line.box), text(line.boxCode),
    text(line.item), text(line.itemName), line.type, line.quantityChange, line.quantityBefore, line.quantityAfter,
    line.shortfall || 0, text(line.batchNumber), time(line.expiryDate), text(line.reason),
    text(model), text(id), text(label), text(line.performedBy), text(line.performedByName), time(line.createdAt)
  ])).digest('hex');
};

/**
 * Add history lines to a kit that is about to be saved. Two changes at the same time can't take the
 * same number: only one of the two saves goes through, and the other starts again.
 */
const writeDown = (box, specs, { user, reference } = {}) => {
  const createdAt = new Date();
  specs.forEach((spec) => {
    box.unrecorded.push({
      _id: new mongoose.Types.ObjectId(),
      company: box.company,
      box: box._id,
      boxCode: box.boxId,
      performedBy: user && user._id,
      performedByName: user && user.name,
      reference,
      createdAt,
      ...spec,
      seq: box.chain.seq + 1,
      previousHash: box.chain.hash
    });
    const line = box.unrecorded[box.unrecorded.length - 1]; // as the schema stores it, e.g. trimmed
    line.hash = seal(line);
    box.chain = { seq: line.seq, hash: line.hash };
  });
};

/** Copy a saved kit's waiting lines to the history, then take them off the kit. Safe to repeat. */
const publish = async (box) => {
  if (!box.unrecorded.length) return 0;
  let ids = box.unrecorded.map((line) => line._id);
  try {
    // Already checked by the schema when the kit was saved, so this goes straight to the driver
    await StockTransaction.collection.insertMany(box.unrecorded.map((line) => line.toObject()), { ordered: false });
  } catch (err) {
    if (err.code !== DUPLICATE_KEY) throw err;
    // Somebody else was faster. Only take off what is really there.
    ids = await StockTransaction.find({ _id: { $in: ids } }).distinct('_id');
  }
  // __v stays the same on purpose: this must not disturb a stock change that is being saved now
  await FirstAidBox.updateOne({ _id: box._id }, { $pull: { unrecorded: { _id: { $in: ids } } } }, { timestamps: false });
  return ids.length;
};

/** Copy what a stopped server left behind. */
const publishWaiting = async () => {
  let lines = 0;
  for (const box of await FirstAidBox.find({ 'unrecorded.createdAt': { $exists: true } })) {
    try {
      lines += await publish(box);
    } catch (err) {
      console.error(`Stock history of kit ${box.boxId} is still waiting:`, err.message);
    }
  }
  return lines;
};

/**
 * Is a kit's history complete and unchanged, and does it lead to what the kit holds now?
 * After a problem the comparison starts afresh, so that one cause isn't reported ten times.
 */
const check = async (boxId) => {
  const box = await FirstAidBox.findById(boxId);
  await publish(box);
  const problems = [];
  const report = (seq, message) => problems.push({ seq, message });
  const units = new Map(); // item -> units according to the history so far
  const names = new Map();
  let last = null;
  let first = null;
  let intact = true; // the seal of the line before
  let lines = 0;

  const cursor = StockTransaction.find({ box: box._id, seq: { $gte: 1, $lte: box.chain.seq } }).sort('seq').lean().cursor();
  for await (const line of cursor) {
    first = first || line;
    lines += 1;
    const expected = last ? last.seq + 1 : 1;
    const item = String(line.item);
    const unchanged = line.hash === seal(line);
    if (line.seq !== expected) {
      report(expected, line.seq - expected === 1 ? `Line ${expected} is missing` : `Lines ${expected} to ${line.seq - 1} are missing`);
      units.clear();
    } else if (last && unchanged && intact && line.previousHash !== last.hash) {
      report(last.seq, `Line ${last.seq} or ${line.seq} was replaced`);
      units.clear();
    }
    if (!unchanged) {
      report(line.seq, `Line ${line.seq} was changed (${line.itemName})`);
      units.clear();
    } else {
      if (units.has(item) && units.get(item) !== line.quantityBefore) {
        report(line.seq, `${line.itemName} went from ${units.get(item)} to ${line.quantityBefore} without a line, before line ${line.seq}`);
      }
      // A retired kit is written off, but keeps its quantities
      names.set(item, line.itemName);
      units.set(item, line.type === 'kit_retired' ? line.quantityBefore : line.quantityAfter);
    }
    last = line;
    intact = unchanged;
  }

  const end = last ? last.seq : 0;
  if (end < box.chain.seq) {
    report(end + 1, box.chain.seq - end === 1 ? `Line ${box.chain.seq} is missing` : `Lines ${end + 1} to ${box.chain.seq} are missing`);
  } else if (last && last.hash !== box.chain.hash) {
    if (intact) report(end, `Line ${end} was replaced`);
  } else {
    box.items.forEach((boxItem) => {
      const item = String(boxItem.item);
      const now = FirstAidBox.itemQuantity(boxItem);
      if (units.has(item) && units.get(item) !== now) {
        report(null, `The kit holds ${now} ${names.get(item)}, but its history ends with ${units.get(item)}`);
      }
    });
  }

  // Lines from outside: without a number although the numbering had begun, or beyond the newest one.
  // The kit is read again last, because honest new lines may have arrived in the meantime.
  const added = first ? await StockTransaction.countDocuments({ box: box._id, seq: null, createdAt: { $gt: first.createdAt } }) : 0;
  const newest = await StockTransaction.findOne({ box: box._id, seq: { $gt: box.chain.seq } }).sort('-seq').select('seq').lean();
  const { chain } = await FirstAidBox.findById(box._id).select('chain');
  if (added || (newest && newest.seq > chain.seq)) report(null, 'Lines were added that the app did not write');

  return {
    ok: problems.length === 0,
    lines,
    since: first && first.createdAt,
    older: await StockTransaction.countDocuments({ box: box._id, seq: null }) - added, // not sealed, so not checked
    problems
  };
};

module.exports = { writeDown, publish, publishWaiting, check, seal };
