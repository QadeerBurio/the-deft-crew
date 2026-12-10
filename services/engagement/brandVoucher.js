const { isObjectIdOrHexString } = require('mongoose');
const { validateItemScope } = require('./voucherOffer');
const Branch = require('../../models/Branch');
const University = require('../../models/University');

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const karachi = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function localTime(now = new Date()) {
  const p = Object.fromEntries(karachi.formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, day: weekdays.indexOf(p.weekday), time: `${p.hour}:${p.minute}` };
}

async function validateVoucher(raw, brands) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || brands?.length !== 1) {
    throw new TypeError('A brand voucher must be linked to exactly one selected brand.');
  }
  if (raw.version != null && raw.version !== 2) throw new TypeError('Unsupported voucher version.');
  const { totalStock, dailyCap, weeklyCap, minimumOrder, universityStock = [], branchIds = [], weekdays: days = [], startTime, endTime } = raw;
  const validCount = (value, min) => Number.isSafeInteger(value) && value >= min && value <= 1_000_000;
  if (!validCount(totalStock, 1) || (dailyCap != null && !validCount(dailyCap, 1))) {
    throw new TypeError('Enter a positive total stock and, if used, a positive daily claim cap.');
  }
  if (weeklyCap != null && !validCount(weeklyCap, 1)) throw new TypeError('Enter a positive weekly stock cap.');
  if (minimumOrder != null && !validCount(minimumOrder, 1)) throw new TypeError('Enter a whole PKR minimum order amount.');
  if (!Array.isArray(universityStock) || universityStock.length > 100 || universityStock.some(row =>
    !isObjectIdOrHexString(row?.university) || !validCount(row.stock, 1))) {
    throw new TypeError('Enter a positive allocation for each selected university.');
  }
  const universities = universityStock.map(row => String(row.university).toLowerCase());
  if (universities.length && (new Set(universities).size !== universities.length ||
      universityStock.reduce((sum, row) => sum + row.stock, 0) !== totalStock ||
      await University.countDocuments({ _id: { $in: universities }, status: 'approved' }) !== universities.length)) {
    throw new TypeError('Select different approved universities and allocate the full voucher stock.');
  }
  if (!Array.isArray(branchIds) || branchIds.length > 100 || branchIds.some(id => !isObjectIdOrHexString(id))) {
    throw new TypeError('Select valid branches.');
  }
  const branches = [...new Set(branchIds.map(id => String(id).toLowerCase()))];
  if (branches.length && await Branch.countDocuments({ _id: { $in: branches }, brand: brands[0] }) !== branches.length) {
    throw new TypeError('All branches must belong to the selected brand.');
  }
  if (!Array.isArray(days) || days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new TypeError('Select valid redemption days.');
  const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  if ((startTime || endTime) && (!clock(startTime) || !clock(endTime) || startTime >= endTime)) {
    throw new TypeError('Enter a start and end time on the same day, with the end after the start.');
  }
  const date = value => {
    if (value == null || value === '') return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new TypeError('Enter valid campaign and expiry dates.');
    return parsed;
  };
  const claimStartsAt = date(raw.claimStartsAt);
  const claimEndsAt = date(raw.claimEndsAt);
  const hardEndsAt = date(raw.hardEndsAt);
  const validHours = raw.validHours ?? undefined;
  if (validHours != null && (raw.version !== 2 || !validCount(validHours, 1) || validHours > 8760)) {
    throw new TypeError('Enter whole voucher validity hours from 1 to 8,760.');
  }
  if ((claimStartsAt && claimEndsAt && claimStartsAt >= claimEndsAt) ||
      (hardEndsAt && ((claimStartsAt && hardEndsAt <= claimStartsAt) || (claimEndsAt && hardEndsAt < claimEndsAt)))) {
    throw new TypeError('The campaign end must follow the start, and the hard expiry must be at or after the campaign end.');
  }
  const blackoutDates = raw.blackoutDates ?? [];
  if (!Array.isArray(blackoutDates) || blackoutDates.length > 100 || blackoutDates.some(value =>
    typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(value + 'T00:00:00+05:00')) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value)) {
    throw new TypeError('Enter valid blackout dates as YYYY-MM-DD.');
  }
  function split(rows, field, allowed) {
    if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => !allowed.includes(String(row?.[field])) || !validCount(row.stock, 1))) {
      throw new TypeError(`Enter valid ${field} stock allocations.`);
    }
    if (rows.length && (new Set(rows.map(row => String(row[field]))).size !== rows.length ||
        rows.reduce((sum, row) => sum + row.stock, 0) !== totalStock)) throw new TypeError(`The ${field} allocation must match total stock.`);
    return rows.map(row => ({ [field]: row[field], stock: row.stock }));
  }
  const genderStock = split(raw.genderStock ?? [], 'gender', ['Female', 'Male']);
  const branchStock = split(raw.branchStock ?? [], 'branch', branches);
  if (genderStock.length && raw.version !== 2 || branchStock.length && raw.version !== 2 || weeklyCap != null && raw.version !== 2) {
    throw new TypeError('These stock rules require a QR brand voucher.');
  }
  const regularDiscountPercent = raw.regularDiscountPercent ?? undefined;
  if (regularDiscountPercent != null && (raw.version !== 2 || !validCount(regularDiscountPercent, 100))) {
    throw new TypeError('Enter a regular counter discount from 1 to 100 percent for a QR voucher.');
  }
  const modes = raw.orderModes ?? [];
  if (!Array.isArray(modes) || modes.some(mode => !['dine_in', 'takeaway', 'delivery'].includes(mode)) ||
      (raw.dineInOnly === true && modes.some(mode => mode !== 'dine_in'))) throw new TypeError('Choose compatible voucher order types.');
  return { validHours, regularDiscountPercent, weeklyCap: weeklyCap ?? undefined, genderStock, branchStock, orderModes: [...new Set(modes)], ...validateItemScope(raw), version: raw.version, poolOnly: raw.version === 2 && raw.poolOnly === true, claimStartsAt, claimEndsAt, hardEndsAt, blackoutDates: [...new Set(blackoutDates)], totalStock, dailyCap: dailyCap ?? undefined, minimumOrder: minimumOrder ?? undefined, universityStock, branchIds: branches,
    weekdays: [...new Set(days)].sort(), startTime: startTime || undefined, endTime: endTime || undefined, dineInOnly: raw.dineInOnly === true };
}

function voucherAllocation(voucher, student) {
  if (!voucher?.universityStock?.length) return undefined;
  return voucher.universityStock.find(row => String(row.university) === String(student?.university)) || null;
}

function canRedeemVoucher(voucher, active, { branchId, dineIn, billAmount, orderMode }, now = new Date()) {
  if (!voucher) return null;
  if (voucher.version !== 2 && !active) return 'This voucher is paused.';
  if (voucher.branchIds?.length && !voucher.branchIds.some(id => String(id) === String(branchId))) {
    return 'Choose an eligible branch.';
  }
  if (voucher.minimumOrder != null && (typeof billAmount !== 'number' || !Number.isFinite(billAmount) ||
      billAmount < voucher.minimumOrder || billAmount > 1_000_000 || Math.round(billAmount * 100) / 100 !== billAmount)) {
    return `This voucher requires a valid bill of PKR ${voucher.minimumOrder.toLocaleString('en-PK')} or more.`;
  }
  if (voucher.orderModes?.length && !voucher.orderModes.includes(orderMode)) return 'Choose an eligible order type.';
  if (voucher.dineInOnly && dineIn !== true && orderMode !== 'dine_in') return 'Confirm that this is a dine-in order.';
  const { date, day, time } = localTime(now);
  if (voucher.blackoutDates?.includes(date)) return 'This voucher cannot be redeemed on this date.';
  if ((voucher.weekdays?.length && !voucher.weekdays.includes(day)) ||
      (voucher.startTime && (time < voucher.startTime || time >= voucher.endTime))) {
    return 'This voucher is outside its redemption hours (Pakistan time).';
  }
  return null;
}

function hasVoucherEligibility(reward, student) {
  if (voucherAllocation(reward.voucher, student) === null || genderAllocation(reward.voucher, student?.gender) === null) return false;
  const campusTargeted = reward.voucher?.universityStock?.length || reward.audience?.universities?.length;
  return reward.voucher?.version !== 2 || !campusTargeted || student?.status === 'Verified';
}

function genderAllocation(voucher, gender) {
  if (!voucher?.genderStock?.length) return undefined;
  return voucher.genderStock.find(row => row.gender === gender) || null;
}

function weekRange(now = new Date()) {
  const { date, day: weekday } = localTime(now);
  const start = +new Date(date + 'T00:00:00Z') - ((weekday + 6) % 7) * 86400000;
  const format = value => new Date(value).toISOString().slice(0, 10);
  return { start: format(start), end: format(start + 7 * 86400000) };
}

function voucherClaimOpen(voucher, now = new Date()) {
  return (!voucher?.claimStartsAt || new Date(voucher.claimStartsAt) <= now) &&
    (!voucher?.claimEndsAt || new Date(voucher.claimEndsAt) > now) &&
    (!voucher?.hardEndsAt || new Date(voucher.hardEndsAt) > now);
}

function voucherExpiry(reward, now = Date.now()) {
  const relative = now + (reward.voucher?.validHours ?? (reward.validDays || 30) * 24) * 3600000;
  return new Date(Math.min(relative, reward.voucher?.hardEndsAt ? new Date(reward.voucher.hardEndsAt).getTime() : Infinity));
}

module.exports = { weekRange, genderAllocation, voucherClaimOpen, voucherExpiry, hasVoucherEligibility, validateVoucher, voucherAllocation, canRedeemVoucher, localTime };
