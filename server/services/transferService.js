const mongoose = require('mongoose');
const FirstAidBox = require('../models/FirstAidBox');
const { ApiError } = require('../utils/http');
const { DAY_MS } = require('../config/constants');
const {
  mutateBox, dispenseFromBoxItem, findBoxItem, itemName, qtyOf, toInt, sameId, idOf
} = require('./stockService');

/**
 * Moves units from one kit to another.
 *
 * That changes two documents, and the server can stop between them. A MongoDB transaction would
 * solve it, but needs a replica set, and this app also runs on a single MongoDB. So each step
 * changes one document, and leaves a note from which anybody can continue:
 *
 *   1. source: take the units out and write them down as `outgoing`, in the same save
 *   2. target: add the units and remember the transfer's id in `incoming`, in the same save
 *   3. source: delete the `outgoing` note
 *
 * If step 3 never happens, step 2 is tried again later and does nothing, because the id is there.
 * The target may also refuse: it was retired, or doesn't hold this item any more. Whichever answer
 * is written into the target first counts, so units can't both arrive and come back.
 */

const KEEP_ANSWERS_DAYS = 30; // far longer than anybody could still be working on a transfer
const WAIT_BEFORE_HELPING_MS = 60 * 1000;

const answerOf = (box, transferId) => {
  const entry = box && box.incoming.id(transferId);
  if (!entry) return null;
  return entry.accepted ? 'accepted' : 'refused';
};

const addBatches = (boxItem, batches) => {
  const before = qtyOf(boxItem);
  batches.forEach(({ quantity, batchNumber, expiryDate, manufacturingDate, supplier, purchaseDate, addedAt }) => {
    boxItem.stocks.push({ quantity, batchNumber, expiryDate, manufacturingDate, supplier, purchaseDate, addedAt });
  });
  return { quantityChange: qtyOf(boxItem) - before, quantityBefore: before, quantityAfter: qtyOf(boxItem) };
};

const referenceTo = (id, label) => ({ model: 'FirstAidBox', id, label });

/** Step 1. Returns the note. */
const send = async (ctx, target, { itemId, quantity, reason }) => {
  const transferId = new mongoose.Types.ObjectId();
  const { box } = await mutateBox({
    ...ctx,
    reference: referenceTo(target._id, target.boxId),
    apply: (source) => {
      const boxItem = findBoxItem(source, itemId);
      const { before, after, taken } = dispenseFromBoxItem(boxItem, quantity, { allowShortfall: false });
      source.outgoing.push({
        _id: transferId, to: target._id, toCode: target.boxId, item: idOf(boxItem.item), itemName: itemName(boxItem),
        batches: taken, reason, by: ctx.user && ctx.user._id, byName: ctx.user && ctx.user.name, startedAt: new Date()
      });
      return [{
        item: idOf(boxItem.item), itemName: itemName(boxItem), type: 'transfer_out',
        quantityChange: after - before, quantityBefore: before, quantityAfter: after,
        reason: reason || `Moved to ${target.boxId}`
      }];
    }
  });
  return { source: box, note: box.outgoing.id(transferId) };
};

/** Step 2. Returns 'accepted' or 'refused', also when that was decided earlier. */
const deliver = async (source, note) => {
  let answer;
  try {
    await mutateBox({
      companyId: idOf(source.company),
      boxId: note.to,
      user: { _id: note.by, name: note.byName },
      reference: referenceTo(source._id, source.boxId),
      apply: (target) => {
        answer = answerOf(target, note._id);
        if (answer) return [];
        const boxItem = findBoxItem(target, note.item);
        const change = addBatches(boxItem, note.batches);
        boxItem.lastRestocked = new Date();
        const oldest = new Date(Date.now() - KEEP_ANSWERS_DAYS * DAY_MS);
        target.incoming = target.incoming.filter((entry) => entry.at > oldest);
        target.incoming.push({ _id: note._id, accepted: true, at: new Date() });
        return [{
          item: note.item, itemName: note.itemName, type: 'transfer_in', ...change,
          reason: note.reason || `Moved from ${source.boxId}`
        }];
      }
    });
    return answer || 'accepted';
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }

  // Retired, or without this item. Say no, unless there is an answer already. Raising __v makes a
  // delivery that is being saved right now fail and look again.
  await FirstAidBox.updateOne(
    { _id: note.to, 'incoming._id': { $ne: note._id } },
    { $push: { incoming: { _id: note._id, accepted: false, at: new Date() } }, $inc: { __v: 1 } }
  );
  return answerOf(await FirstAidBox.findById(note.to), note._id) || 'refused';
};

/** Step 3 after a yes. */
const forget = (source, note) => FirstAidBox.updateOne(
  { _id: source._id }, { $pull: { outgoing: { _id: note._id } }, $inc: { __v: 1 } }
);

/** Step 3 after a no: back into the source, in the same save that deletes the note. */
const takeBack = (source, note) => mutateBox({
  companyId: idOf(source.company),
  boxId: source._id,
  user: { _id: note.by, name: note.byName },
  reference: referenceTo(note.to, note.toCode),
  allowInactive: true,
  apply: (box) => {
    if (!box.outgoing.id(note._id)) return []; // somebody else did it
    box.outgoing.pull(note._id);
    let boxItem = box.items.find((i) => sameId(i.item, note.item));
    if (!boxItem) {
      box.items.push({ item: note.item, requiredQty: 0, stocks: [] });
      boxItem = box.items[box.items.length - 1];
    }
    return [{
      item: note.item, itemName: note.itemName, type: 'transfer_in', ...addBatches(boxItem, note.batches),
      reason: `Returned: ${note.toCode || 'the other kit'} could not take it`
    }];
  }
});

/** Steps 2 and 3. Safe to run again, and by several servers at once. */
const settle = async (source, note) => {
  if (await deliver(source, note) === 'accepted') {
    await forget(source, note);
    return 'moved';
  }
  await takeBack(source, note);
  return 'returned';
};

const transfer = async (ctx, { to, itemId, quantity, reason }) => {
  const units = toInt(quantity, 'Quantity', { min: 1 });
  if (sameId(to, ctx.boxId)) throw ApiError.badRequest('Choose a different kit');
  const target = mongoose.Types.ObjectId.isValid(String(to))
    && await FirstAidBox.findOne({ _id: to, company: ctx.companyId, isActive: true }).select('boxId department items.item');
  if (!target) throw ApiError.notFound('The kit to move to was not found');
  if (ctx.guard) ctx.guard(target);
  if (!target.items.some((i) => sameId(i.item, itemId))) throw ApiError.badRequest(`Add this item to ${target.boxId} first`);

  const { source, note } = await send(ctx, target, { itemId, quantity: units, reason: reason ? String(reason).trim() : undefined });
  let status = 'pending';
  try {
    status = await settle(source, note);
  } catch (err) {
    // The units are written down in the source, so finishOpenTransfers will deliver them.
    console.error(`Transfer ${note._id} from ${source.boxId} will be finished later:`, err.message);
  }
  return { box: source, target, item: note.itemName, quantity: units, status };
};

/** Finish what a stopped server left behind. */
const finishOpenTransfers = async (now = new Date()) => {
  const limit = new Date(now.getTime() - WAIT_BEFORE_HELPING_MS);
  const sources = await FirstAidBox.find({ 'outgoing.startedAt': { $lte: limit } });
  let finished = 0;
  for (const source of sources) {
    for (const note of source.outgoing.filter((n) => n.startedAt <= limit)) {
      try {
        await settle(source, note);
        finished += 1;
      } catch (err) {
        console.error(`Transfer ${note._id} from ${source.boxId} is still open:`, err.message);
      }
    }
  }
  return finished;
};

module.exports = { transfer, finishOpenTransfers, send, deliver, settle };
