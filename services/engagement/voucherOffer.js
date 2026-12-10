const { billDiscount, billBelowMinimum } = require('./rewardRules');

const advancedKinds = ['bogo', 'combo', 'upgrade', 'entry', 'cashback', 'custom'];
const staffDelivery = ['item', 'upgrade', 'entry', 'custom'];
const integer = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;

function validateOffer(raw) {
  if (!advancedKinds.includes(raw?.kind)) return null;
  const { kind, item, value, buyQty, getQty, maxDiscountAmount } = raw;
  if (['bogo', 'combo', 'upgrade', 'entry', 'custom'].includes(kind) &&
      (typeof item !== 'string' || !item.trim() || item.trim().length > 120)) {
    throw new TypeError('Enter the item, upgrade, admission, or custom benefit.');
  }
  if ((kind === 'combo' || kind === 'cashback') && !integer(value, kind === 'cashback' ? 10000 : 1000000)) {
    throw new TypeError('Enter a valid combo price or positive Crew Points amount.');
  }
  if (kind === 'bogo' && (!integer(buyQty, 50) || !integer(getQty, 50))) throw new TypeError('Enter valid buy and free-item quantities.');
  if (maxDiscountAmount != null && !integer(maxDiscountAmount, 1000000)) throw new TypeError('Enter a valid maximum discount.');
  return { kind, item: typeof item === 'string' ? item.trim() : undefined,
    value: ['combo', 'cashback'].includes(kind) ? value : undefined,
    buyQty: kind === 'bogo' ? buyQty : undefined, getQty: kind === 'bogo' ? getQty : undefined,
    maxDiscountAmount: ['bogo', 'combo'].includes(kind) ? maxDiscountAmount ?? 1000 : undefined };
}

function validateItemScope(raw) {
  const rules = {};
  for (const field of ['eligibleItems', 'excludedItems']) {
    const values = raw[field] ?? [];
    if (!Array.isArray(values) || values.length > 30 || values.some(item => typeof item !== 'string' || !item.trim() || item.trim().length > 100)) {
      throw new TypeError('Enter at most 30 valid item or category names per list.');
    }
    rules[field] = [...new Set(values.map(value => value.trim()))];
  }
  return rules;
}

function paisa(amount) {
  const cents = Math.round(amount * 100);
  if (typeof amount !== 'number' || !Number.isSafeInteger(cents) || cents / 100 !== amount || cents < 1 || cents > 100000000) {
    throw new TypeError('Enter a valid PKR amount up to 1,000,000.');
  }
  return cents;
}

function calculate(benefit, voucher, input = {}) {
  if (voucher?.version !== 2) return billDiscount(benefit, input.billAmount);
  if (input.applyRegularDiscount === true && (!voucher.regularDiscountPercent || !['percent', 'amount'].includes(benefit?.kind))) {
    throw new TypeError('This voucher does not allow a regular discount.');
  }
  const scoped = !!(voucher.eligibleItems?.length || voucher.excludedItems?.length);
  if (scoped && input.itemsConfirmed !== true) throw new TypeError('Confirm the eligible items and exclusions.');
  if (benefit?.kind !== 'bogo' && staffDelivery.includes(benefit?.kind)) {
    if (input.fulfilled !== true) throw new TypeError('Confirm that the promised benefit was provided.');
    return null;
  }
  if (benefit?.kind === 'cashback') return null;
  if (billBelowMinimum(benefit, input.billAmount)) return null;
  const bill = paisa(input.billAmount);
  const partial = scoped || benefit?.kind === 'combo' || benefit?.kind === 'bogo';
  const eligible = partial ? paisa(input.eligibleSubtotal) : bill;
  if (eligible > bill) throw new TypeError('The eligible subtotal cannot exceed the bill.');
  let discount;
  if (benefit?.kind === 'combo') {
    if (input.itemsConfirmed !== true || eligible <= benefit.value * 100) throw new TypeError('Confirm the combo items and enter a subtotal above the combo price.');
    discount = Math.min(eligible - benefit.value * 100, benefit.maxDiscountAmount * 100);
  } else if (benefit?.kind === 'bogo') {
    if (input.itemsConfirmed !== true || !Number.isSafeInteger(input.itemQuantity) || input.itemQuantity < benefit.buyQty + benefit.getQty) {
      throw new TypeError('Confirm the eligible items and enter enough purchased and free items.');
    }
    const free = paisa(input.freeItemsTotal);
    if (free > eligible) throw new TypeError('The free-item total cannot exceed the eligible subtotal.');
    discount = Math.min(free, benefit.maxDiscountAmount * 100);
  } else {
    const scopeBenefit = { ...benefit, minBillAmount: undefined };
    const calculated = billDiscount(scopeBenefit, eligible / 100);
    if (!calculated) return null;
    discount = Math.round(calculated.discountAmount * 100);
  }
  const regular = input.applyRegularDiscount === true
    ? Math.min(bill - discount, Math.round(bill * voucher.regularDiscountPercent / 100)) : 0;
  return { billAmount: bill / 100, discountAmount: (discount + regular) / 100, amountDue: (bill - discount - regular) / 100,
    ...(regular ? { regularDiscountAmount: regular / 100, voucherDiscountAmount: discount / 100 } : {}) };

}

async function awardCashback(redemption) {
  const benefit = redemption.snapshot?.benefit;
  if (benefit?.kind !== 'cashback' || redemption.status !== 'used' || redemption.cashbackAwardedAt) return;
  await require('./points').award(redemption.voucherOwner || redemption.user, benefit.value, 'voucher_cashback',
    { refType: 'voucher', refId: String(redemption._id), idemKey: `voucher-cashback:${redemption._id}` });
  await require('../../models/RewardRedemption').updateOne({ _id: redemption._id }, { $set: { cashbackAwardedAt: new Date() } });
}

module.exports = { advancedKinds, validateOffer, validateItemScope, calculate, awardCashback };
