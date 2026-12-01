const FIELDS = [
  ['name', 'fullName'],
  ['headline', 'headline'],
  ['bio', 'bio'],
  ['profileImage', 'photoUrl'],
];

function accountFields(profile, changes) {
  return Object.fromEntries(FIELDS.filter(([, field]) => Object.hasOwn(changes, field))
    .map(([key, field]) => [key, profile[field] ?? '']));
}

async function syncProfessionalIdentity(userId, account, changes) {
  const update = Object.fromEntries(FIELDS.filter(([key]) => Object.hasOwn(changes, key))
    .map(([key, field]) => [field, account[key] ?? '']));
  if (!Object.keys(update).length) return;

  const ProfessionalProfile = require('../models/ProfessionalProfile');
  const profile = await ProfessionalProfile.findOne({ userId });
  if (!ProfessionalProfile.isBlank(profile)) {
    await ProfessionalProfile.updateOne({ _id: profile._id }, { $set: update }, { runValidators: true });
  }
}

module.exports = { accountFields, syncProfessionalIdentity };
