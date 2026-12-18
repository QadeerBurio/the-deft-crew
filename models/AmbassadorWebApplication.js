// models/AmbassadorWebApplication.js
// A campus ambassador application sent from the public website (gettdc.pk/ambassador), by someone who may have no
// account. Kept apart from PartnerApplication (one per signed-in user, unique `user`), so that model and its index stay
// as they are. Shown in the admin Crew Inbox (kind "web_application") and e-mailed to HR (services/crew/webApplication.js).
const mongoose = require('mongoose');

const LEVELS = ['university', 'college', 'O/A levels'];
const CITIES = ['Karachi', 'Lahore', 'Islamabad', 'Other'];

const ambassadorWebApplicationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 200, index: true },
    phone: { type: String, required: true, trim: true, maxlength: 20 },
    institute: { type: String, required: true, trim: true, maxlength: 150 },
    level: { type: String, enum: LEVELS, default: 'university' },
    city: { type: String, enum: CITIES, default: 'Karachi' },
    program: { type: String, trim: true, maxlength: 100, default: '' },
    instagram: { type: String, trim: true, maxlength: 60, default: '' },
    why: { type: String, required: true, maxlength: 2000 },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: '' }, // internal: the applicant has no account to see it
    // the copy sent to the HR mailbox: whether it went out (the application is kept either way)
    hrEmail: {
      sent: { type: Boolean, default: false },
      at: { type: Date, default: null },
      error: { type: String, default: '' },
    },
    // the same person sending the form again while pending updates this one (count and last time)
    submissions: { type: Number, default: 1 },
    lastSubmittedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

ambassadorWebApplicationSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('AmbassadorWebApplication', ambassadorWebApplicationSchema);
module.exports.LEVELS = LEVELS;
module.exports.CITIES = CITIES;
