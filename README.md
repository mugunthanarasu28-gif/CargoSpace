# CargoSpace

Web app where small exporters and importers find and book spare space in partially filled containers, trucks, rail wagons and air ULDs from verified local logistics providers. Works on phones and desktops.

## Run it

Needs **Node.js 22.13 or newer** (it uses Node's built-in SQLite, so there is nothing to compile).

```bash
npm install
cp .env.example .env      # optional; defaults work without it
npm start                 # http://localhost:3000
npm test                  # end-to-end API test of the whole flow
```

Demo accounts created on first run:

| Role | Email | Password |
|---|---|---|
| Admin | admin@cargospace.local | admin123 |
| Approved provider | provider@demo.in | demo123 |
| Trader (exporter) | trader@demo.in | demo123 |

Data lives in `data/cargo.db`. Delete that folder to start fresh. Set `SEED_DEMO=0` to skip demo data.

## What it does

**Provider registration with inspection.** Rail, road, sea and air providers apply in the app (legal name, GSTIN, PAN, licence, address, fleet, modes). Each application gets an automatic data-quality score out of 100 (format checks on GSTIN, PAN, PAN-GSTIN match, mobile number, PIN code, completeness). An admin schedules a physical inspection, records the findings as passed or failed, and then approves, rejects or requests changes. **Approve is blocked unless the inspection passed and the score is at least `MIN_APPROVAL_SCORE` (70).** Providers see their status, score and what to fix, and can resubmit. Suspending an approved provider closes their listings.

**Trader self-registration.** Exporters and importers sign up instantly with no checks.

**Live container-wise availability.** Approved providers list each container/vehicle with trip, capacity (CBM and kg), space already filled offline, and price per CBM. All traders and approved providers see free space per container, with a fill bar, filters by mode/route/minimum CBM, and live updates over WebSockets the moment anyone books, pays or edits.

**Click to book and pay.** A trader picks CBM and weight, sees the total, and the space is held for `HOLD_MINUTES` (15) while they pay. Overbooking is blocked inside a database transaction. Unpaid holds expire and the space is released automatically. Payment is verified on the server by signature before a booking is confirmed.

**Chat.** One-to-one trader and provider chat with real-time delivery, typing indicator and unread counts. Traders start a chat from any container; providers from a booking.

## Payment gateway

`src/payments/` holds swappable gateways behind one small interface (`createOrder`, `verifyPayment`, `publicConfig`, optional `verifyWebhook`).

- **mock** (default): a simulated checkout so the full flow works without any account. Never use in production.
- **razorpay**: set `PAYMENT_GATEWAY=razorpay`, `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (test keys start with `rzp_test_`). Uses Razorpay Orders + Checkout and verifies the payment signature. For webhooks, point Razorpay at `POST /api/webhooks/razorpay` and set `RAZORPAY_WEBHOOK_SECRET`.

To add another gateway (Cashfree, PayU, Stripe), add a module with the same shape and select it in `src/payments/index.js`.

## Stack

Node.js + Express, SQLite (`node:sqlite`), Socket.IO for live availability and chat, and a plain HTML/CSS/JS single-page front end with no build step.

```
src/server.js        API routes, booking/payment logic, realtime
src/db.js            schema and demo seed
src/quality.js       provider data-quality scoring
src/payments/        mock and Razorpay gateways
public/              index.html, app.js, styles.css
test/flow.test.js    end-to-end test
```

## Not in this first version

- Document uploads for provider applications (GST certificate, licence scans)
- Email/SMS notifications, password reset, OTP verification
- Refunds and cancellation of paid bookings (handled by chat for now)
- Invoices/GST on bookings, provider payouts (Razorpay Route could split payments)
- Map/distance search for "nearby" containers (currently text match on origin/destination)
- Production hardening: HTTPS, rate limiting, Postgres for multi-server deployments
