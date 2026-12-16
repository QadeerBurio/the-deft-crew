const Reward = require('../../models/Reward');
const RewardRedemption = require('../../models/RewardRedemption');
const { availableSlot, brandStockLeft, createRewardCode, extraStockLeft } = require('./rewardStock');
const { voucherExpiry, localTime, canRedeemVoucher, voucherAllocation, genderAllocation } = require('./brandVoucher');
const voucherOffer = require('./voucherOffer');
const { billBelowMinimum } = require('./rewardRules');
const { generateCode } = require('./rewardCodes');
const { recordSafe } = require('../domainEvents');
const { sharedMethods } = require('../../utils/redeemMethod');

function periodKey(now, frequency) {
  const { date, day } = localTime(now);
  if (frequency === 'day') return date;
  if (frequency === 'month') return date.slice(0, 7);
  if (frequency === 'week') return new Date(+new Date(date + 'T00:00:00Z') - ((day + 6) % 7) * 86400000).toISOString().slice(0, 10);
  return null;
}

const useKey = (wallet, brand) => wallet.wallet.mode === 'pick_one' ? 'one' : String(brand);

const ownerOf = claim => claim.voucherOwner || claim.user;

function snapshotVoucher(voucher) {
  const { eligibleItems, excludedItems, branchStock, branchIds, weekdays, startTime, endTime, minimumOrder, blackoutDates, dineInOnly, orderModes, regularDiscountPercent } = voucher;
  return { version: 2, eligibleItems, excludedItems, branchStock, branchIds, weekdays, startTime, endTime, minimumOrder, blackoutDates, dineInOnly, orderModes, regularDiscountPercent };
}

async function issueWallet(campaign, student, pool, observations, source, automatic) {
  if (!pool.length) return null;
  const entries = pool.map(({ reward, brand }) => ({
    reward: reward._id, brand: brand._id, brandName: brand.brandName || brand.name, title: reward.title,
    description: reward.description, benefit: reward.benefit, rules: snapshotVoucher(reward.voucher),
  }));
  const expiresAt = new Date(Math.min(...pool.map(({ reward }) => +voucherExpiry(reward))));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const filter = { voucherCampaign: campaign._id };
    if (await RewardRedemption.exists({ ...filter, $or: [{ user: student._id }, { voucherOwner: student._id }] })) return null;
    const prior = campaign.issueLimit ? await RewardRedemption.find(filter).select('campaignIssueSlot').lean() : [];
    const slot = campaign.issueLimit ? availableSlot(prior, 'campaignIssueSlot', campaign.issueLimit) : undefined;
    if (slot === null) return null;
    try {
      const result = await RewardRedemption.create({
        reward: campaign._id, voucherCampaign: campaign._id, campaignUserSlot: 1, campaignIssueSlot: slot,
        ...(campaign.exclusiveGroup ? { voucherConflictGroup: campaign.exclusiveGroup, voucherConflictOwner: student._id } : {}),
        user: student._id, voucherOwner: student._id, voucherGiftable: campaign.giftable === true, giftVersion: 0, status: 'active', expiresAt, code: generateCode('TDC'), costPoints: 0,
        voucherAutoIssued: automatic || undefined, voucherIssueSource: source, voucherEligibility: observations,
        voucherUniversity: student.university || undefined,
        voucherProfile: { university: student.university || undefined, gender: student.gender, city: student.city, verified: student.status === 'Verified' },
        // a wallet redeems only by the methods every voucher in it shares (feat/redeem-methods)
        snapshot: { title: campaign.title, description: campaign.description, brands: entries.map(row => row.brand), voucher: { version: 2 },
          redeemMethods: sharedMethods(pool.map(({ reward }) => reward)) },
        wallet: { mode: campaign.scope, entries, completionPoints: campaign.completionPoints, usage: campaign.usage },
      });
      await recordSafe('voucher.wallet.issued', String(result._id), {
        actor: student._id, subject: { kind: 'RewardRedemption', id: result._id }, data: { campaign: String(campaign._id) },
      });
      return presentWallet(result.toObject(), []);
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  return null;
}

async function slotChecked(row, university, user, now, repeat = false, gender) {
  const reward = await Reward.findById(row.reward).select('voucher perUserLimit').lean();
  if (!reward?.voucher) return null;
  const limits = reward.voucher;
  const allocation = voucherAllocation(limits, { university });
  if (allocation === null) return null;
  const day = localTime(now).date;
  const [stock, usedAtUni, usedToday, usedByUser, extra] = await Promise.all([
    brandStockLeft(row.reward, row.brand, limits.totalStock),
    allocation ? RewardRedemption.countDocuments({ reward: row.reward, rewardBrand: row.brand, voucherUniversity: university,
      $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: now } }],
    }) : 0,
    limits.dailyCap ? RewardRedemption.countDocuments({ reward: row.reward, voucherClaimDay: day }) : 0,
    reward.perUserLimit && !repeat ? RewardRedemption.countDocuments({ reward: row.reward, user }) : 0,
    extraStockLeft(row.reward, limits, gender, now),
  ]);
  return stock > 0 && extra > 0 && (!allocation || usedAtUni < allocation.stock) && (!limits.dailyCap || usedToday < limits.dailyCap) &&
    (!reward.perUserLimit || usedByUser < reward.perUserLimit) ? {
      stock: limits.totalStock, weeklyCap: limits.weeklyCap, genderStock: genderAllocation(limits, gender)?.stock, dailyCap: limits.dailyCap, universityStock: allocation?.stock, perUserLimit: repeat ? undefined : reward.perUserLimit, day,
    } : null;
}

async function checkWallet(wallet, brand, now = new Date()) {
  const row = wallet.wallet.entries.find(item => String(item.brand) === String(brand));
  if (!row) return { reason: 'This brand is outside the voucher.' };
  if (wallet.status !== 'active' || new Date(wallet.expiresAt) <= now) return { row, reason: 'This voucher is unavailable.' };
  const repeat = wallet.wallet.mode === 'repeat';
  let key = useKey(wallet, brand);
  if (repeat) {
    const usage = wallet.wallet.usage;
    const prior = await RewardRedemption.countDocuments({ walletId: wallet._id });
    if (!usage.unlimited && prior >= usage.uses) return { row, reason: 'This voucher has no uses left.' };
    const period = periodKey(now, usage.frequency);
    key = period ? `period:${period}` : `use:${prior + 1}`;
    if (usage.cooldownDays && await RewardRedemption.exists({ walletId: wallet._id, status: 'used',
      usedAt: { $gt: new Date(+now - usage.cooldownDays * 86400000) },
    })) return { row, reason: 'This voucher is still in its cooldown period.' };
  }
  if (await RewardRedemption.exists({ walletId: wallet._id, walletUseKey: key })) {
    return { row, reason: repeat ? 'This voucher was already used for this period.' : 'This voucher was already used.' };
  }
  const slots = await slotChecked(row, wallet.voucherUniversity, ownerOf(wallet), now, repeat, wallet.voucherProfile?.gender);
  return { row, slots, key, reason: slots ? null : 'This brand has no vouchers available.' };
}

async function redeemWallet(wallet, brand, input) {
  const now = new Date();
  const { row, slots, key, reason } = await checkWallet(wallet, brand, now);
  if (reason) throw new TypeError(reason);
  const ruleError = canRedeemVoucher(row.rules, true, input, now);
  if (ruleError) throw new TypeError(ruleError);
  if (row.rules.branchIds?.length && !await require('../../models/Branch').exists({ _id: input.branchId, brand })) {
    throw new TypeError('This branch is no longer available.');
  }
  if (billBelowMinimum(row.benefit, input.billAmount)) throw new TypeError('The bill is below this brand’s minimum order amount.');
  const bill = voucherOffer.calculate(row.benefit, row.rules, input);
  const branchLimit = row.rules.branchStock?.find(item => String(item.branch) === String(input.branchId))?.stock;
  if (row.rules.branchStock?.length && branchLimit == null) throw new TypeError('Choose a branch allocated voucher stock.');
  const used = await createRewardCode({
    reward: row.reward, rewardBrand: row.brand, user: ownerOf(wallet), expiresAt: wallet.expiresAt,
    code: generateCode('TDC'), status: 'used', usedAt: now, usedBy: brand, usedBranch: row.rules.branchIds?.length ? input.branchId : undefined,
    voucherUniversity: wallet.voucherUniversity, voucherGender: wallet.voucherProfile?.gender, voucherProfile: wallet.voucherProfile, voucherClaimDay: slots.day,
    walletId: wallet._id, walletUseKey: key, costPoints: 0, bill: bill || undefined,
    snapshot: { title: row.title, description: row.description, benefit: row.benefit, brands: [row.brand], voucher: row.rules },
  }, slots.stock, { ...slots, branchStock: branchLimit });
  await voucherOffer.awardCashback(used).catch(error => console.error('[voucher cashback]', error.message));
  await recordSafe('voucher.wallet.used', String(used._id), {
    actor: brand, subject: { kind: 'RewardRedemption', id: used._id },
    data: { wallet: String(wallet._id), brand: String(brand) },
  });
  const repeat = wallet.wallet.mode === 'repeat';
  const complete = wallet.wallet.mode === 'pick_one' || ((!repeat || !wallet.wallet.usage.unlimited) &&
    await RewardRedemption.countDocuments({ walletId: wallet._id }) >= (repeat ? wallet.wallet.usage.uses : wallet.wallet.entries.length));
  if (complete) {
    await RewardRedemption.updateOne({ _id: wallet._id, status: 'active' }, { $set: { status: 'used', usedAt: now } })
      .catch(error => console.error('[voucher wallet state]', error.message));
    if (wallet.wallet.mode === 'pass' && wallet.wallet.completionPoints > 0) {
      await require('./points').award(ownerOf(wallet), wallet.wallet.completionPoints, 'voucher_pass_completed',
        { refType: 'voucher_campaign', refId: String(wallet.voucherCampaign), idemKey: `voucher-pass-complete:${wallet._id}` })
        .catch(error => console.error('[voucher pass completion]', error.message));
    }
  }
  await require('../../models/Notification').create({
    recipient: ownerOf(wallet), type: 'Promotion', title: complete && wallet.wallet.mode === 'pass' ? 'Voucher pass complete' : 'Voucher used',
    description: `${row.title} was redeemed at ${row.brandName}.`,
    metadata: { route: 'Rewards', pushType: 'points_reward_used', event: 'points_reward_used', recipientId: String(ownerOf(wallet)), params: { usedRedemptionId: String(wallet._id) } },
  }).catch(error => console.error('[voucher wallet notification]', error.message));
  return used;
}

async function presentWallet(wallet, redemptions, includeStock = false) {
  const used = new Set(redemptions.map(item => String(item.rewardBrand)));
  const repeat = wallet.wallet.mode === 'repeat';
  const usesLeft = repeat && !wallet.wallet.usage.unlimited ? Math.max(0, wallet.wallet.usage.uses - redemptions.length) : null;
  const done = repeat ? usesLeft === 0 : wallet.wallet.mode === 'pick_one' ? used.size > 0 : wallet.wallet.entries.every(row => used.has(String(row.brand)));
  const expired = new Date(wallet.expiresAt) <= new Date();
  const status = wallet.status !== 'active' ? wallet.status : done ? 'used' : expired ? 'expired' : 'active';
  const entries = await Promise.all(wallet.wallet.entries.map(async row => {
    let state = !repeat && used.has(String(row.brand)) ? 'used' : status !== 'active' ? 'locked' : 'available';
    if (includeStock && state === 'available' && (await checkWallet(wallet, row.brand)).reason) state = 'unavailable';
    return { name: row.brandName, id: row.brand, title: row.title, benefit: row.benefit, description: row.description, state };
  }));
  return { _id: wallet._id, status, createdAt: wallet.createdAt, expiresAt: wallet.expiresAt, snapshot: wallet.snapshot,
    voucherGiftable: wallet.voucherGiftable && !wallet.giftedAt && !redemptions.length,
    wallet: { mode: wallet.wallet.mode, entries, usesLeft, frequency: repeat ? wallet.wallet.usage.frequency : undefined } };
}

module.exports = { ownerOf, snapshotVoucher, issueWallet, checkWallet, redeemWallet, presentWallet };
