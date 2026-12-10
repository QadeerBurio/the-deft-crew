const { isObjectIdOrHexString } = require('mongoose');
const VoucherGroup = require('../../models/VoucherGroup');
const { eligible, validateAudience } = require('./rewardRules');

async function validateGroup(raw) {
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 100 || !['manual', 'upload', 'rule'].includes(raw.kind)) {
    throw new TypeError('Enter a group name and select a group type.');
  }
  const audience = await validateAudience(raw.audience || {});
  let emails = [];
  if (raw.kind === 'upload') {
    if (typeof raw.csv !== 'string' || raw.csv.length > 150000) throw new TypeError('Upload a CSV with one email address per row.');
    emails = [...new Set(raw.csv.split(/\r?\n/).map(row => row.replace(/^\uFEFF/, '').trim().replace(/^"|"$/g, '').toLowerCase())
      .filter(row => row && row !== 'email'))];
    if (!emails.length || emails.length > 2000 || emails.some(email => !/^[^\s,@"<>]+@[^\s,@"<>]+\.[^\s,@"<>]+$/.test(email) || email.length > 254)) {
      throw new TypeError('Use one valid email per row (up to 2,000), with an optional email header.');
    }
  }
  if (raw.kind === 'manual' && !audience.students.length) throw new TypeError('Select at least one student.');
  if (raw.kind === 'rule' && !Object.values(audience).some(values => values.length)) throw new TypeError('Choose at least one group rule.');
  return { name: raw.name.trim(), kind: raw.kind, emails, audience };
}

async function validateGroupIds(ids = []) {
  if (!Array.isArray(ids) || ids.length > 50 || ids.some(id => !isObjectIdOrHexString(id))) throw new TypeError('Select valid voucher groups.');
  const idsUnique = [...new Set(ids.map(id => String(id).toLowerCase()))];
  if (idsUnique.length && await VoucherGroup.countDocuments({ _id: { $in: idsUnique } }) !== idsUnique.length) {
    throw new TypeError('One of the selected groups no longer exists.');
  }
  return idsUnique;
}

function groupMatches(group, student) {
  if (group.kind === 'upload') {
    return student.emailVerified === true && group.emails.includes(String(student.email || '').trim().toLowerCase());
  }
  if (group.kind === 'manual') return group.audience.students.some(id => String(id) === String(student._id));
  return eligible(group, student) && (!group.audience.universities.length || student.status === 'Verified');
}

async function canJoinGroups(campaign, student, groups) {
  const included = new Set((campaign.groups || []).map(String));
  const excluded = new Set((campaign.excludedGroups || []).map(String));
  if (!included.size && !excluded.size) return true;
  const list = groups || await VoucherGroup.find({ _id: { $in: [...included, ...excluded] } }).lean();
  const matches = list.filter(group => groupMatches(group, student));
  return !matches.some(group => excluded.has(String(group._id))) &&
    (!included.size || matches.some(group => included.has(String(group._id))));

}

module.exports = { validateGroup, validateGroupIds, canJoinGroups };
