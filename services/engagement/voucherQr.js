const { createHmac } = require('node:crypto');
const jwt = require('jsonwebtoken');

const PREFIX = 'tdc-voucher:';
function key() {
  if (!process.env.JWT_SECRET) throw new Error('Voucher signing is unavailable.');
  return createHmac('sha256', process.env.JWT_SECRET).update('tdc:voucher-qr:v2').digest();
}

function sign(claimId, audience, brand, version = 0) {
  return PREFIX + jwt.sign({ ...(brand ? { brand } : {}), version }, key(), {
    subject: String(claimId), audience, algorithm: 'HS256', expiresIn: audience === 'voucher-scan' ? 90 : 180,
  });
}

function read(value, audience) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX) || value.length > 1024) return null;
  try {
    return jwt.verify(value.slice(PREFIX.length), key(), { audience, algorithms: ['HS256'] });
  } catch {
    return null;
  }
}

module.exports = { sign, read };
