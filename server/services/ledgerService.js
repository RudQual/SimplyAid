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
 */

const DUPLICATE_KEY = 11000;

/** Add history lines to a kit that is about to be saved. */
const writeDown = (box, specs, { user, reference } = {}) => {
  const createdAt = new Date();
  specs.forEach((spec) => box.unrecorded.push({
    _id: new mongoose.Types.ObjectId(),
    company: box.company,
    box: box._id,
    boxCode: box.boxId,
    performedBy: user && user._id,
    performedByName: user && user.name,
    reference,
    createdAt,
    ...spec
  }));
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

module.exports = { writeDown, publish, publishWaiting };
