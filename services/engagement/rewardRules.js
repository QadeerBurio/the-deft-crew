const { isObjectIdOrHexString } = require('mongoose');
const User = require('../../models/User');
const University = require('../../models/University');

const unique = (values) => [...new Set(values)];
const cityKey = (city) => typeof city === 'string' ? city.trim().toLowerCase() : '';
const matchingCity = (city) => new RegExp('^\\s*' + city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');

function audienceOf(reward = {}) {
  const audience = reward.audience || {};
  return {
    students: unique((audience.students || []).map(id => String(id).toLowerCase()).concat(reward.recipientStudent ? [String(reward.recipientStudent).toLowerCase()] : [])).sort(),
    universities: unique((audience.universities || []).map(id => String(id).toLowerCase())).sort(),
    cities: unique((audience.cities || []).map(cityKey).filter(Boolean)).sort(),
  };
}

function audienceQuery(reward, afterStudent) {
  const { students, universities, cities } = audienceOf(reward);
  return {
    role: 'student',
    ...(students.length || afterStudent ? { _id: {
      ...(students.length ? { $in: students } : {}),
      ...(afterStudent ? { $gt: afterStudent } : {}),
    } } : {}),
    ...(universities.length ? { university: { $in: universities } } : {}),
    ...(cities.length ? { city: { $in: cities.map(matchingCity) } } : {}),
  };
}

function eligible(reward, student) {
  const { students, universities, cities } = audienceOf(reward);
  return (!students.length || students.includes(String(student?._id))) &&
    (!universities.length || universities.includes(String(student?.university))) &&
    (!cities.length || cities.includes(cityKey(student?.city)));
}

async function validateAudience(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Choose a valid reward audience.');
  for (const key of ['students', 'universities', 'cities']) {
    const list = raw[key] ?? [];
    if (!Array.isArray(list) || list.length > 100 ||
        list.some(value => typeof value !== 'string' || (key === 'cities' ? !cityKey(value) || value.length > 80 : !isObjectIdOrHexString(value)))) {
      throw new TypeError('Select valid students, universities and cities, up to 100 values in each field.');
    }
  }
  const audience = audienceOf({ audience: raw });
  const [students, universities] = await Promise.all([
    audience.students.length ? User.countDocuments({ _id: { $in: audience.students }, role: 'student' }) : 0,
    audience.universities.length ? University.countDocuments({ _id: { $in: audience.universities }, status: 'approved' }) : 0,
  ]);
  if (students !== audience.students.length || universities !== audience.universities.length) {
    throw new TypeError('Select existing students and approved universities.');
  }
  return audience;
}

const validCost = (reward) => reward.claimMode === 'free' ? reward.costPoints === 0
  : Number.isSafeInteger(reward.costPoints) && reward.costPoints >= 1;
const catalogCost = { $or: [{ costPoints: { $gte: 1 } }, { claimMode: 'free', costPoints: 0 }] };

function validateBenefit(raw) {
  if (raw == null) return null; // Existing rewards with written details.
  if (raw.kind === 'item' && typeof raw.item === 'string' && raw.item.trim() && raw.item.trim().length <= 120) {
    return { kind: 'item', item: raw.item.trim() };
  }
  if (['percent', 'amount'].includes(raw.kind) && Number.isSafeInteger(raw.value) && raw.value >= 1 &&
      raw.value <= (raw.kind === 'percent' ? 100 : 1_000_000)) return { kind: raw.kind, value: raw.value };
  throw new TypeError('Enter a percentage from 1 to 100, a positive PKR amount, or an item name.');
}

function billDiscount(benefit, amount) {
  if (!['percent', 'amount'].includes(benefit?.kind)) return null;
  const paisa = Math.round(amount * 100);
  if (typeof amount !== 'number' || !Number.isSafeInteger(paisa) || amount !== paisa / 100 || paisa < 1 || paisa > 100_000_000) {
    throw new TypeError('Enter a valid bill amount in PKR, up to 1,000,000.');
  }
  const discount = benefit.kind === 'percent' ? Math.round(paisa * benefit.value / 100) : Math.min(paisa, benefit.value * 100);
  return { billAmount: paisa / 100, discountAmount: discount / 100, amountDue: (paisa - discount) / 100 };
}

module.exports = { audienceOf, audienceQuery, eligible, validateAudience, validCost, catalogCost, validateBenefit, billDiscount, cityKey };
