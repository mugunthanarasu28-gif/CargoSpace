// Local stand-in gateway so the whole booking flow works without any account or keys.
// Never use in production: anyone can "pay".
const crypto = require('crypto');
const SECRET = process.env.MOCK_PAYMENT_SECRET || crypto.randomBytes(16).toString('hex');

const sign = (orderId, paymentId) => crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

module.exports = {
  name: 'mock',
  async createOrder() {
    return { orderId: 'mock_order_' + crypto.randomBytes(8).toString('hex') };
  },
  // Used by the mock checkout endpoint to simulate the gateway's callback.
  simulatePayment(orderId) {
    const paymentId = 'mock_pay_' + crypto.randomBytes(8).toString('hex');
    return { paymentId, signature: sign(orderId, paymentId) };
  },
  verifyPayment({ orderId, paymentId, signature }) {
    if (!orderId || !paymentId || !signature) return false;
    return sign(orderId, paymentId) === signature;
  },
  publicConfig() {
    return { gateway: 'mock' };
  },
};
