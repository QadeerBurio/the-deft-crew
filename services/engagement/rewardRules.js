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
    genders: unique(audience.genders || []).sort(),
    cities: unique((audience.cities || []).map(cityKey).filter(Boolean)).sort(),
  };
}

function audienceQuery(reward, afterStudent) {
  const { students, universities, cities, genders } = audienceOf(reward);
  return {
    role: 'student',
    ...(genders.length ? { gender: { $in: genders } } : {}),
    ...(students.length || afterStudent ? { _id: {
      ...(students.length ? { $in: students } : {}),
      ...(afterStudent ? { $gt: afterStudent } : {}),
    } } : {}),
    ...(universities.length ? { university: { $in: universities } } : {}),
    ...(cities.length ? { city: { $in: cities.map(matchingCity) } } : {}),
  };
}

function eligible(reward, student) {
  const { students, universities, cities, genders } = audienceOf(reward);
  return (!genders.length || genders.includes(student?.gender)) &&
    (!students.length || students.includes(String(student?._id))) &&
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
  if (raw.genders != null && (!Array.isArray(raw.genders) || raw.genders.some(gender => !['Male', 'Female'].includes(gender)))) {
    throw new TypeError('Choose Male, Female, or leave gender unrestricted.');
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

function claimScope(reward, brandId) {
  const brands = reward.brands ?? (reward.brand ? [reward.brand] : []);
  const perBrand = reward.redemptionMode === 'per_brand';
  const needsBrand = perBrand || !!reward.brandTerms?.length;
  if (!needsBrand) {
    return { brands, brand: reward.voucher ? brands[0] : reward.brand || null, stock: reward.voucher?.totalStock, benefit: reward.benefit, limit: reward.perUserLimit ?? 1, filter: { status: { $in: ['active', 'used'] } }, keySuffix: '' };
  }
  const brand = isObjectIdOrHexString(brandId) && brands.find(id => String(id) === String(brandId).toLowerCase());
  if (!brand) return null;
  const terms = reward.brandTerms?.find(row => String(row.brand) === String(brand));
  return {
    brands: [brand], brand, benefit: terms?.benefit || reward.benefit,
    stock: terms?.stock, terms: terms?.terms,
    limit: perBrand ? terms?.perUserLimit ?? 1 : reward.perUserLimit ?? 1,
    filter: perBrand ? { rewardBrand: brand } : { status: { $in: ['active', 'used'] } },
    keySuffix: perBrand ? `:${brand}` : '',
  };
}

function validateBrandTerms(raw, brands) {
  if (!Array.isArray(raw) || raw.length > 100 || (raw.length && (brands?.length ?? 0) < 2)) {
    throw new TypeError('Brand terms require at least two selected brands.');
  }
  const seen = new Set();
  return raw.map(row => {
    const brand = String(row?.brand || '').toLowerCase();
    if (!brands.some(id => String(id) === brand) || seen.has(brand)) throw new TypeError('Each brand terms row must belong to a different selected brand.');
    seen.add(brand);
    for (const [value, label, min] of [[row.stock, 'stock', 0], [row.perUserLimit, 'student limit', 1]]) {
      if (value != null && (!Number.isSafeInteger(value) || value < min || value > 1_000_000)) {
        throw new TypeError(`Enter a valid whole-number brand ${label}.`);
      }
    }
    if (row.terms != null && (typeof row.terms !== 'string' || row.terms.length > 500)) throw new TypeError('Brand terms must be 500 characters or fewer.');
    if (row.benefit != null && row.benefit.kind !== 'percent') throw new TypeError('A brand discount must be a percentage.');
    return { brand, stock: row.stock ?? undefined, perUserLimit: row.perUserLimit ?? undefined,
      benefit: row.benefit == null ? undefined : validateBenefit(row.benefit), terms: row.terms?.trim() || undefined };
  });
}

function brandIdsForRedemption(redemption) {
  if (Array.isArray(redemption.snapshot?.brands)) return redemption.snapshot.brands;
  if (Object.hasOwn(redemption.snapshot || {}, 'brand')) {
    return redemption.snapshot.brand ? [redemption.snapshot.brand] : [];
  }
  if (redemption.rewardBrand) return [redemption.rewardBrand];
  if (Array.isArray(redemption.reward?.brands)) return redemption.reward.brands;
  const legacyBrand = redemption.reward?.brand?._id || redemption.reward?.brand;
  return legacyBrand ? [legacyBrand] : [];
}

function issuedForBrand(brandId) {
  return [
    { 'snapshot.brands': brandId },
    { 'snapshot.brands': { $exists: false }, 'snapshot.brand': brandId },
    { 'snapshot.brands': { $exists: false }, 'snapshot.brand': { $exists: false }, rewardBrand: brandId },
  ];
}

function acceptedAtBrand(brandId) {
  return { $or: [
    ...issuedForBrand(brandId),
    { 'snapshot.brands': { $size: 0 } },
    { 'snapshot.brands': { $exists: false }, 'snapshot.brand': null, rewardBrand: null },
  ] };
}

function validateBenefit(raw) {
  if (raw == null) return null; // Existing rewards with written details.
  if (raw.kind === 'item' && typeof raw.item === 'string' && raw.item.trim() && raw.item.trim().length <= 120) {
    return { kind: 'item', item: raw.item.trim() };
  }
  if (['percent', 'amount'].includes(raw.kind) && Number.isSafeInteger(raw.value) && raw.value >= 1 &&
      raw.value <= (raw.kind === 'percent' ? 100 : 1_000_000)) {
    const minimum = raw.minBillAmount;
    if (minimum != null && (raw.kind !== 'percent' || !Number.isSafeInteger(minimum) || minimum < 1 || minimum > 1_000_000 || raw.maxBillAmount != null)) {
      throw new TypeError('Enter a minimum bill amount from PKR 1 to 1,000,000 for a percentage reward.');
    }
    const maxDiscount = raw.maxDiscountAmount;
    if (maxDiscount != null && (raw.kind !== 'percent' || !Number.isSafeInteger(maxDiscount) || maxDiscount < 1 || maxDiscount > 1_000_000)) {
      throw new TypeError('Enter a maximum discount from PKR 1 to 1,000,000 for a percentage reward.');
    }
    const cap = raw.maxBillAmount;
    if (cap != null && (raw.kind !== 'percent' || !Number.isSafeInteger(cap) || cap < 1 || cap > 1_000_000)) {
      throw new TypeError('The percentage bill limit must be a whole PKR amount from 1 to 1,000,000.');
    }
    return { kind: raw.kind, value: raw.value, ...(minimum != null ? { minBillAmount: minimum } : {}), ...(maxDiscount != null ? { maxDiscountAmount: maxDiscount } : {}), ...(cap != null ? { maxBillAmount: cap } : {}) };
  }
  throw new TypeError('Enter a percentage from 1 to 100, a positive PKR amount, or an item name.');
}

function billBelowMinimum(benefit, amount) {
  return benefit?.kind === 'percent' && benefit.minBillAmount != null && amount < benefit.minBillAmount;
}

function billDiscount(benefit, amount) {
  if (!['percent', 'amount'].includes(benefit?.kind)) return null;
  const paisa = Math.round(amount * 100);
  if (typeof amount !== 'number' || !Number.isSafeInteger(paisa) || amount !== paisa / 100 || paisa < 1 || paisa > 100_000_000) {
    throw new TypeError('Enter a valid bill amount in PKR, up to 1,000,000.');
  }
  if (billBelowMinimum(benefit, amount)) return null;
  const eligiblePaisa = benefit.kind === 'percent' && benefit.maxBillAmount != null
    ? Math.min(paisa, benefit.maxBillAmount * 100) : paisa;
  const discount = benefit.kind === 'percent'
    ? Math.min(Math.round(eligiblePaisa * benefit.value / 100), (benefit.maxDiscountAmount ?? Infinity) * 100)
    : Math.min(paisa, benefit.value * 100);
  return { billAmount: paisa / 100, discountAmount: discount / 100, amountDue: (paisa - discount) / 100 };
}

module.exports = { claimScope, validateBrandTerms, brandIdsForRedemption, issuedForBrand, acceptedAtBrand, audienceOf, audienceQuery, eligible, validateAudience, validCost, catalogCost, validateBenefit, billDiscount, billBelowMinimum, cityKey };
