const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  brand: { type: mongoose.Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
  claim: mongoose.Schema.Types.ObjectId,
  giftVersion: Number,
});

module.exports = mongoose.model('VoucherCounter', schema);
