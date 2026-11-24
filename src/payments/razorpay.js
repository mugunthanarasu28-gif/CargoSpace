// Razorpay (India). Use test-mode keys (rzp_test_...) from https://dashboard.razorpay.com/app/keys
const crypto = require('crypto');

const KEY_ID = process.env.RAZORPAY_KEY_ID;
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

function safeEqual(a, b) {
  const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

module.exports = {
  name: 'razorpay',

  async createOrder({ amountPaise, receipt, notes }) {
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic ' + Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64'),
      },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Razorpay order failed: ${body?.error?.description || res.status}`);
    return { orderId: body.id };
  },

  verifyPayment({ orderId, paymentId, signature }) {
    if (!orderId || !paymentId || !signature) return false;
    const expected = crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    return safeEqual(expected, signature);
  },

  verifyWebhook(rawBody, signatureHeader) {
    if (!WEBHOOK_SECRET || !signatureHeader) return false;
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
    return safeEqual(expected, signatureHeader);
  },

  publicConfig() {
    return { gateway: 'razorpay', keyId: KEY_ID, checkoutScript: 'https://checkout.razorpay.com/v1/checkout.js' };
  },
};
