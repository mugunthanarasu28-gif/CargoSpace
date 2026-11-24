// Payment gateway selection. Every gateway exposes the same small interface:
//   name                                   -> string
//   createOrder({ amountPaise, receipt, notes }) -> Promise<{ orderId }>
//   verifyPayment({ orderId, paymentId, signature }) -> boolean
//   publicConfig()                         -> data the browser needs (never secrets)
//   verifyWebhook?(rawBody, signatureHeader) -> boolean
// To add Stripe, PayU, Cashfree, etc., write another module with this shape and select it below.
const razorpay = require('./razorpay');
const mock = require('./mock');

function pick() {
  const wanted = (process.env.PAYMENT_GATEWAY || '').toLowerCase();
  if (wanted === 'mock') return mock;
  if (wanted === 'razorpay' || (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)) {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      console.warn('PAYMENT_GATEWAY=razorpay but RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET are missing; using mock gateway.');
      return mock;
    }
    return razorpay;
  }
  return mock;
}

const gateway = pick();
console.log(`Payment gateway: ${gateway.name}`);
module.exports = gateway;
