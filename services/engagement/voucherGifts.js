const { createHmac, randomBytes } = require('node:crypto');
const VoucherCampaign = require('../../models/VoucherCampaign');
const Reward = require('../../models/Reward');
const RewardRedemption = require('../../models/RewardRedemption');
const Notification = require('../../models/Notification');
const { audienceMatches } = require('./voucherCampaigns');
const { canJoinGroups } = require('./voucherGroups');
const { evaluator } = require('./voucherEligibility');
const { eligible } = require('./rewardRules');
const { hasVoucherEligibility } = require('./brandVoucher');
const { recordSafe } = require('../domainEvents');
const { redemptionRedeemMethods } = require('../../utils/redeemMethod');
const { generateCode } = require('./rewardCodes');

function digest(kind, value) {
  return createHmac('sha256', process.env.JWT_SECRET).update(`voucher-gift:${kind}:${value}`).digest('hex');
}

const emailKey = value => String(value || '').trim().toLowerCase();
const ownerFilter = owner => ({ $or: [{ voucherOwner: owner }, { voucherOwner: null, user: owner }] });
const idle = now => ({ $or: [{ walletLockUntil: null }, { walletLockUntil: { $lte: now } }] });

async function invite(id, owner, email, now = new Date()) {
  email = emailKey(email);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new TypeError('Enter the recipient’s email address.');
  const token = randomBytes(18).toString('base64url');
  const claim = await RewardRedemption.findOne({
    _id: id, voucherGiftable: true, status: 'active', giftedAt: null, expiresAt: { $gt: now }, ...ownerFilter(owner),
  }).select('wallet expiresAt').lean();
  if (!claim || (claim.wallet && await RewardRedemption.exists({ walletId: claim._id }))) return null;
  const expiresAt = new Date(Math.min(+new Date(claim.expiresAt), +now + 7 * 86400000));
  const result = await RewardRedemption.updateOne({ _id: id, status: 'active', giftedAt: null, expiresAt: { $gt: now },
    $and: [ownerFilter(owner), idle(now)],
  }, { $set: { giftInvite: { tokenDigest: digest('token', token), emailDigest: digest('email', email), expiresAt } } });
  return result.modifiedCount ? { token, expiresAt } : null;
}

async function accept(token, student, now = new Date()) {
  if (!student || student.emailVerified !== true || typeof token !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(token)) return null;
  const lease = new Date(+now + 60000);
  const filter = {
    status: 'active', voucherGiftable: true, giftedAt: null, expiresAt: { $gt: now },
    'giftInvite.tokenDigest': digest('token', token), 'giftInvite.emailDigest': digest('email', emailKey(student.email)),
    'giftInvite.expiresAt': { $gt: now }, ...idle(now),
  };
  const claim = await RewardRedemption.findOneAndUpdate(filter, { $set: { walletLockUntil: lease } },
    { returnDocument: 'after' }).lean();
  if (!claim) return null;
  try {
    if (String(claim.voucherOwner || claim.user) === String(student._id) ||
        (claim.wallet && await RewardRedemption.exists({ walletId: claim._id }))) return null;
    const campaign = await VoucherCampaign.findById(claim.voucherCampaign).lean();
    if (!campaign?.giftable || !audienceMatches(campaign, student) || !await canJoinGroups(campaign, student) ||
        !(await evaluator(student)(campaign.eligibility)).eligible) return null;
    if (await RewardRedemption.exists({ voucherCampaign: claim.voucherCampaign,
      $or: [{ user: student._id }, { voucherOwner: student._id }],
    })) return null;
    if (claim.voucherConflictGroup && await RewardRedemption.exists({ voucherConflictGroup: claim.voucherConflictGroup,
      $or: [{ user: student._id }, { voucherConflictOwner: student._id }],
    })) return null;
    const rewardIds = claim.wallet ? claim.wallet.entries.map(row => row.reward) : [claim.reward];
    const rewards = await Reward.find({ _id: { $in: rewardIds } }).lean();
    if (rewards.length !== rewardIds.length || rewards.some(reward => !eligible(reward, student) || !hasVoucherEligibility(reward, student) ||
      (reward.voucher?.universityStock?.length && String(student.university) !== String(claim.voucherUniversity)) ||
      (reward.voucher?.genderStock?.length && student.gender !== claim.voucherProfile?.gender))) return null;
    const currentTime = new Date();
    const updated = await RewardRedemption.findOneAndUpdate({
      _id: claim._id, status: 'active', walletLockUntil: lease, expiresAt: { $gt: currentTime }, 'giftInvite.expiresAt': { $gt: currentTime },
    }, {
      $set: { voucherOwner: student._id, giftedAt: currentTime,
        // a voucher that redeems by code gets a new code on gift (feat/redeem-methods): the giver saw the old one
        ...(redemptionRedeemMethods(claim).includes('code') ? { code: generateCode('TDC') } : {}),
        ...(claim.voucherConflictGroup ? { voucherConflictOwner: student._id } : {}),
        voucherProfile: { university: student.university || null, gender: student.gender, city: student.city, verified: student.status === 'Verified' },
        voucherUniversity: student.university || null },
      $inc: { giftVersion: 1 },
      $unset: { giftInvite: '', walletLockUntil: '' },
    }, { returnDocument: 'after' }).lean();
    if (!updated) return null;
    await recordSafe('voucher.gift.accepted', String(updated._id), {
      actor: student._id, subject: { kind: 'RewardRedemption', id: updated._id },
    });
    await Notification.create({
      recipient: student._id, type: 'Promotion', title: 'You received a voucher',
      description: `${updated.snapshot.title} is ready in My rewards.`,
      metadata: { event: 'reward_available', route: 'Rewards', recipientId: String(student._id), params: { usedRedemptionId: String(updated._id) } },
    }).catch(error => console.error('[voucher gift notification]', error.message));
    return updated;
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  } finally {
    await RewardRedemption.updateOne({ _id: claim._id, walletLockUntil: lease }, { $unset: { walletLockUntil: '' } });
  }
}

async function cancelInvite(id, owner) {
  const now = new Date();
  const result = await RewardRedemption.updateOne({
    _id: id, voucherGiftable: true, giftedAt: null, status: 'active', $and: [ownerFilter(owner), idle(now)],
  }, { $unset: { giftInvite: '' } });
  return result.matchedCount > 0;
}

module.exports = { invite, accept, cancelInvite, ownerFilter, idle };
