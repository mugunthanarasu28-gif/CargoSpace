# CargoSpace

Web app where small exporters and importers find and book spare space in partially filled containers, trucks, rail wagons and air ULDs from verified local logistics providers. It runs in any browser and as Android and iOS apps, all from the same code.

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

**Live container-wise availability.** Approved providers list each container/vehicle with trip, capacity (CBM and kg), space already filled offline, and price per CBM. All traders and approved providers see free space per container, with a fill bar, filters by mode/route/minimum CBM, and live updates over WebSockets the moment anyone books, cancels or edits.

**Driver and cargo details, direct contact.** Each listing carries a driver/contact name, phone number and cargo details. Registered traders and admins see them on the listing; other providers do not.

**Click to reserve, no online payment.** A trader enters CBM, weight, cargo and a phone number, and the space is reserved at once. Overbooking is blocked inside a database transaction. The trader gets the driver's contact and the provider gets the trader's, and they agree price, pickup and payment themselves. The price shown is an estimate. Either side can cancel, which frees the space.

**Chat.** One-to-one trader and provider chat with real-time delivery, typing indicator and unread counts. Traders start a chat from any container; providers from a booking.

**Safety and accounts.** Users accept terms at sign-up, can report or block each other, and can delete their account in the app or at `/delete-account`. Admins review reports and suspend users. Abusive words are stopped before posting.

## Phone apps

`mobile/` wraps the same screens as Android and iOS apps with [Capacitor](https://capacitorjs.com). The screens ship inside the app and talk to your hosted server.

```bash
npm install
cd mobile && npm install
CARGOSPACE_SERVER=https://your-server npm run sync   # PowerShell: $env:CARGOSPACE_SERVER="https://your-server"; npm run sync
npx cap open android                                 # needs Android Studio; `ios` needs a Mac with Xcode
```

GitHub Actions builds both apps on every pull request and uses them on an Android emulator and an iPhone simulator. To publish, follow [docs/STORE_GUIDE.md](docs/STORE_GUIDE.md). Hosting is described in `render.yaml`.

## Stack

Node.js + Express, SQLite (`node:sqlite`), Socket.IO for live availability and chat, and a plain HTML/CSS/JS single-page front end with no build step.

```
src/server.js        API routes, booking logic, realtime
src/db.js            schema and demo seed
src/quality.js       provider data-quality scoring
public/              index.html, app.js, styles.css
src/pages.js         privacy, terms, support and account deletion pages
test/flow.test.js    end-to-end test
mobile/              Android and iOS apps
```

## Not in this first version

- Document uploads for provider applications (GST certificate, licence scans)
- Push, email or SMS notifications, password reset, OTP verification
- Online payment (removed; see git history for the earlier Razorpay version), invoices/GST
- Map/distance search for "nearby" containers (currently text match on origin/destination)
- Postgres for running more than one server
