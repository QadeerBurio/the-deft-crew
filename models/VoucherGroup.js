const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  name: { type: String, required: true },
  kind: { type: String, enum: ['manual', 'upload', 'rule'], required: true },
  audience: {
    students: [mongoose.Schema.Types.ObjectId], universities: [mongoose.Schema.Types.ObjectId],
    genders: [String], cities: [String],
  },
  emails: [String],
}, { timestamps: true });

module.exports = mongoose.model('VoucherGroup', schema);
