const { isObjectIdOrHexString } = require('mongoose');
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
  const { totalStock, dailyCap, minimumOrder, universityStock = [], branchIds = [], weekdays: days = [], startTime, endTime } = raw;
  const validCount = (value, min) => Number.isSafeInteger(value) && value >= min && value <= 1_000_000;
  if (!validCount(totalStock, 1) || (dailyCap != null && !validCount(dailyCap, 1))) {
    throw new TypeError('Enter a positive total stock and, if used, a positive daily claim cap.');
  }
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
  return { totalStock, dailyCap: dailyCap ?? undefined, minimumOrder: minimumOrder ?? undefined, universityStock, branchIds: branches,
    weekdays: [...new Set(days)].sort(), startTime: startTime || undefined, endTime: endTime || undefined, dineInOnly: raw.dineInOnly === true };
}

function voucherAllocation(voucher, student) {
  if (!voucher?.universityStock?.length) return undefined;
  return voucher.universityStock.find(row => String(row.university) === String(student?.university)) || null;
}

function canRedeemVoucher(voucher, active, { branchId, dineIn, billAmount }, now = new Date()) {
  if (!voucher) return null;
  if (!active) return 'This voucher is paused.';
  if (voucher.branchIds?.length && !voucher.branchIds.some(id => String(id) === String(branchId))) {
    return 'Choose an eligible branch.';
  }
  if (voucher.minimumOrder != null && (typeof billAmount !== 'number' || !Number.isFinite(billAmount) ||
      billAmount < voucher.minimumOrder || billAmount > 1_000_000 || Math.round(billAmount * 100) / 100 !== billAmount)) {
    return `This voucher requires a valid bill of PKR ${voucher.minimumOrder.toLocaleString('en-PK')} or more.`;
  }
  if (voucher.dineInOnly && dineIn !== true) return 'Confirm that this is a dine-in order.';
  const { day, time } = localTime(now);
  if ((voucher.weekdays?.length && !voucher.weekdays.includes(day)) ||
      (voucher.startTime && (time < voucher.startTime || time >= voucher.endTime))) {
    return 'This voucher is outside its redemption hours (Pakistan time).';
  }
  return null;
}

module.exports = { validateVoucher, voucherAllocation, canRedeemVoucher, localTime };
