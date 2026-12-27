# CargoSpace: current development status

> **Later the same day** the app was changed to work like ride sharing. That added stops, date and weight search, city names, accept and decline, trip alerts, a notification list and ratings, and fixed bugs B1 to B7, B10 and B11. The report below describes the version before that.

Inspected on 27 December 2026. **Version inspected:** commit `403878d`, branch `claude/project-thread-56tjtm` ([PR 2](https://github.com/mugunthanarasu28-gif/CargoSpace/pull/2)).

**Which version you have matters.** PR 1 and PR 2 are both still open:

| Where | What it is |
|---|---|
| `main` on GitHub | v1. Still has the old simulated and Razorpay payment code in `src/payments/`. |
| PR 1 | v2. Payment removed, driver and cargo details added. |
| **PR 2 (this report)** | v2 plus phone apps, account deletion, reports, blocking and hosting setup. Includes PR 1. |

The copy on your Windows computer was not inspected. If it came from the v1 or v2 zip, it lacks some features listed here.

**How this was checked.** All source files were read. The existing tests were run. About 45 extra API checks and a full walk through the screens in Chromium were run on a temporary copy with a throwaway database. No project file was changed except this report. Anything only read in the code, and not run, says so.

**Labels:** **Working** = built and seen working. **Partial** = works with gaps. **UI only** = screen with no backend. **Not built**.
No UI-only features were found: every screen checked talks to the real backend.

---

## 1. Project overview

### Technology
| Part | Used |
|---|---|
| Server | Node.js 22.13+, Express 4, Socket.IO 4 |
| Database | SQLite through Node's built-in `node:sqlite` (one file, `data/cargo.db`). Not MongoDB, so it has tables, not collections. |
| Passwords | bcryptjs |
| Web screens | Plain HTML, CSS and JavaScript. No framework and no build step. |
| Phone apps | Capacitor 8 (Android 7+, iOS 15+) around the same screens |
| Automated checks | GitHub Actions |
| Hosting | `render.yaml` for Render. Not deployed yet. |

### Architecture
One Node process serves the screens, the JSON API and live updates. `public/app.js` is a single-page app: it reads the address hash (such as `#/market`), calls `/api/...`, and listens on Socket.IO for live changes. The phone apps carry a copy of the same screens and call the hosted server.

### Main files
| File | Purpose |
|---|---|
| `src/server.js` (649 lines) | All API routes, permissions, booking rules, live updates |
| `src/db.js` | Tables, upgrade of older databases, admin and demo data |
| `src/quality.js` | Scores a provider application out of 100 |
| `src/moderation.js` | Blocks a short list of abusive words |
| `src/ratelimit.js` | Limits login and sign-up attempts |
| `src/pages.js` | Privacy, terms, support and account deletion pages |
| `public/app.js` (791 lines), `styles.css`, `index.html` | All screens |
| `mobile/` | Android and iOS projects, `build.mjs`, `native.js`, phone tests |
| `test/flow.test.js` | API tests |
| `.github/workflows/ci.yml`, `store-build.yml` | Automated tests, store builds |
| `docs/STORE_GUIDE.md` | Hosting and store steps |

### How it works today
1. A trader registers and gets in at once. A provider applies and waits.
2. The admin schedules an inspection, records the result and approves the provider.
3. The provider lists a container or vehicle with its spare space, price, driver name and phone.
4. Traders see it live, filter, and reserve space. The free space drops for everyone immediately.
5. Both sides see each other's phone number and can chat. They agree price and payment outside the app.

---

## 2. Features

### Registration and login
| Feature | Status | Where |
|---|---|---|
| Trader self-registration | Working | `POST /api/auth/register-trader` |
| Provider application | Working | `POST /api/auth/apply-provider` |
| Login, logout, 30-day sessions | Working | `POST /api/auth/login`, `/logout` |
| Terms acceptance | Working | `POST /api/me/accept-terms` |
| Account deletion | Working | `POST /api/account/delete`, `/delete-account` |
| Email or phone verification (OTP) | Not built | |
| Forgot or change password | Not built | No endpoint exists |
| Edit own name, phone or company | Not built | Providers can edit only before approval |

### Roles and permissions
| Feature | Status | Notes |
|---|---|---|
| Trader, provider and admin roles | Working | Wrong-role requests were refused with 401, 403 or 404 |
| Unapproved providers kept out of the market | Working | 403 |
| Driver phone hidden from rival providers | Working | Covered by a test |
| Permission change applied to live updates | Partial | See bugs B1 and B2 |
| Several staff logins per company, several admins | Not built | |

### Transport provider and driver
| Feature | Status | Notes |
|---|---|---|
| Application, score, resubmit | Working | `PUT /api/provider/application` |
| List, edit, close or mark departed | Partial | Works, but bad dates and weights are accepted (B3) |
| See bookings received, cancel them | Working | `GET /api/provider/bookings`, `POST /api/bookings/:id/cancel` |
| Accept or decline a booking | Not built | Bookings confirm instantly |
| Upload GST, licence or vehicle papers | Not built | Only numbers are typed in |
| Driver login | Not built | A driver is a name and phone on a listing |
| Delete or copy a listing, repeat trips | Not built | |

### Exporter and importer
| Feature | Status |
|---|---|
| Browse live space with driver and cargo details | Working |
| Reserve space, see My bookings, cancel | Working |
| Post a shipment need for providers to answer | Not built |
| Change a booking's size | Not built (cancel and rebook) |

### Cargo capacity listings
| Feature | Status | Notes |
|---|---|---|
| Space in CBM and kg, price per CBM | Working | |
| Free space worked out from bookings | Working | |
| Live updates | Working | A new listing appeared in a second browser without a refresh |
| Structured cargo type (hazardous, chilled and so on) | Not built | Free text only |
| Photos and documents | Not built | |

### Search and matching
| Feature | Status | Notes |
|---|---|---|
| Filter by mode, from, to, minimum CBM | Working | `GET /api/containers` |
| Place matching | Partial | Plain text. Searching "Madras" does not find "Chennai". |
| Filter by date, weight, price or cargo type | Not built | A date in the request is ignored |
| Nearby search, map, stops along a route | Not built | |
| Automatic matching or saved alerts | Not built | |

### Booking and reservations
| Feature | Status | Notes |
|---|---|---|
| Instant reservation | Working | `POST /api/bookings` |
| Overbooking prevention (CBM and kg) | Working | 20 simultaneous requests for 3 CBM of 10: 3 accepted, 17 refused |
| Provider cannot shrink below booked space | Working | 409 |
| Cancel by either side frees the space | Working | |
| Stages such as accepted, picked up, delivered | Not built | Only `confirmed` and `cancelled` |

### Chat and notifications
| Feature | Status | Notes |
|---|---|---|
| Live chat, typing sign, unread count | Working | Unread and delivery tested; typing sign only read in the code |
| Report, block and abusive-word filter | Partial | Works, but a blocked user can still open a listing by its ID (B5) |
| Older messages | Partial | Only the latest 200 load |
| In-app alerts | Partial | Shown only while the app is open |
| Push, email, SMS or WhatsApp alerts | Not built | |

### Payment tracking
| Feature | Status |
|---|---|
| Estimated price on each booking | Working |
| Recording agreed price, or paid and unpaid status | Not built |
| Invoices or receipts | Not built |

### Admin
| Feature | Status | Notes |
|---|---|---|
| Review, inspect, approve, reject, request changes | Working | Approval without a passed inspection was refused |
| Reports, suspend and restore users | Working | |
| Search all users, see all bookings, statistics | Not built | |
| Record of which admin did what | Not built | |

### Other
| Feature | Status | Notes |
|---|---|---|
| Android app | Working in an emulator | Login, booking, chat, Back button and reopening passed |
| iOS app | Partial | Opening and showing live listings was tested in a simulator. Booking and chat were not. |
| Store files | Not tested | `store-build.yml` has never run; it needs your store accounts |
| Hosting | Not deployed | |

---

## 3. Technical status

### API endpoints
All endpoints below exist in `src/server.js` and answered correctly in tests or checks, except where a bug is noted.

| Group | Endpoints |
|---|---|
| Sign-in | `POST /api/auth/register-trader`, `/apply-provider`, `/login`, `/logout`; `GET /api/me` |
| Account | `POST /api/me/accept-terms`, `POST /api/account/delete` |
| Safety | `GET` and `POST /api/blocks`, `DELETE /api/blocks/:id`, `POST /api/reports` |
| Admin | `GET /api/admin/providers`; `POST /api/admin/providers/:id/schedule`, `/inspection`, `/decision`; `GET /api/admin/reports`; `POST /api/admin/reports/:id/resolve`; `POST /api/admin/users/:id/suspend` |
| Market | `GET /api/containers`, `GET /api/containers/:id` |
| Provider | `PUT /api/provider/application`; `GET` and `POST /api/provider/containers`; `PATCH /api/provider/containers/:id`; `GET /api/provider/bookings` |
| Bookings | `GET` and `POST /api/bookings`, `POST /api/bookings/:id/cancel` |
| Chat | `GET` and `POST /api/conversations`; `GET` and `POST /api/conversations/:id/messages` (the `POST` is the fallback when live chat is down, and was only read) |
| Other | `GET /healthz`, `/privacy`, `/terms`, `/support`, `/delete-account` |

Live events: `container:update`, `container:removed`, `booking:new`, `booking:cancelled`, `chat:message`, `chat:typing`, `provider:status`, `admin:applications`, `admin:reports`.

### Database tables
```
users 1-1 provider_profiles        users 1-n sessions
users (provider) 1-n containers    containers 1-n bookings    users (trader) 1-n bookings
users n-n users through conversations (one per trader and provider pair) 1-n messages
users n-n users through blocks     users 1-n reports (linked to a chat or listing when given)
```
Foreign keys are on. Deleting a user also deletes their listings, bookings and chats, **including the other party's copy**. A v1 database was upgraded successfully and accepted a new booking.

### Security already in place
- Passwords are hashed. Session tokens are random. The browser cookie is `HttpOnly` and `SameSite=Lax`, and `Secure` over HTTPS.
- Database queries use parameters. Screen text is escaped: script and image tags typed into listing fields and a company name did not run.
- Login and sign-up are limited to 30 attempts per 15 minutes per address.
- The server refuses to start in production with the demo admin password (checked).
- `npm audit` reports 0 known vulnerabilities in the server packages.

### Bugs found
All were reproduced unless marked "read in code".

| # | Problem | Where | Priority |
|---|---|---|---|
| B1 | A provider whose approval is withdrawn **keeps receiving live listing updates** until they reconnect. Driver phones are not included. | Socket rooms are joined once, `src/server.js:626` | High |
| B2 | A newly approved provider gets **no live updates** until they reload. | Same place | High |
| B3 | Listings accept impossible values: departure `2027-99-99` or in 2020, arrival before departure or the word "soon", filled weight above capacity, and transport modes the provider was not approved for. | `containerFields()` in `src/server.js` | High |
| B4 | A suspended trader's booking keeps holding space. | `POST /api/admin/users/:id/suspend` | High |
| B5 | Any trader can open a closed listing, and a blocked user can open the blocker's listing, by ID. The driver's phone is included. | `GET /api/containers/:id` | High |
| B6 | An approved provider can start a chat with any trader by ID, although the code comment says only traders who booked them. This allows spam. | `POST /api/conversations` | Medium |
| B7 | Trader sign-up accepts any text as a phone number. | `POST /api/auth/register-trader` | Medium |
| B8 | Two providers can register with the same GSTIN. | `POST /api/auth/apply-provider` | Medium |
| B9 | Inspections accept any text as a date, and can be marked passed before the inspection date. | `/schedule`, `/inspection` | Medium |
| B10 | A malformed cookie causes a 500 error on that request. | `parseCookies()` | Low |
| B11 | "Today" uses UTC, so between midnight and 5:30 am in India yesterday's trips still show (read in code). | `/api/containers`, `today()` in `app.js` | Low |
| B12 | The server leaves a live connection open after logout. The screens close it themselves. | `/api/auth/logout` | Low |

### Technical debt
- `src/server.js` and `public/app.js` each hold everything in one file. This is manageable now; split them by area as features are added.
- No indexes on lookup columns such as `bookings.container_id` and `messages.conversation_id`. It will slow down as data grows.
- No paging on listings, bookings or the admin list.
- Chat messages and reports have no rate limit.
- Database upgrades are hand-written in `db.js`, with no version number.
- SQLite allows one server only. That is fine for launch.
- No automatic backups in the project, and no error alerts.

---

## 4. Business readiness

| Need | Ready? | Reason |
|---|---|---|
| Providers list unused capacity | **Yes, with gaps** | Works end to end. Fix B3 first. |
| Exporters find transport | **Partly** | Text search only, with no date filter |
| Match routes and cargo | **No** | People must search themselves; nothing checks cargo type |
| Book and manage capacity | **Partly** | Booking and cancelling work. No acceptance or delivery stages. |
| Prevent overbooking | **Yes** | Checked under simultaneous requests, for volume and weight |
| Track direct payments | **No** | Only an estimated price is stored |
| Admin verifies providers | **Yes, with gaps** | The process is enforced, but there are no document uploads and GSTIN is checked for format only |

---

## 5. What is missing, by priority

No payment gateway is recommended at this stage.

**Critical (before real users)**
1. Put the server online. Today it runs only on one computer.
2. Forgot password and change password. A user who forgets a password is locked out for good.
3. Automatic database backups.

**High priority**
1. Fix bugs B1 to B5.
2. Alerts when the app is closed (push or email). Without them, providers miss bookings.
3. Email or phone verification.
4. Date and weight filters in search.
5. Provider accepts or declines a booking, then marks it picked up and delivered.
6. Manual payment tracking: agreed price, and "paid" confirmed by both sides.
7. Provider document uploads.

**Medium priority**
1. Bugs B6 to B9.
2. City list with alternative names, so Madras finds Chennai.
3. Cargo types with allowed and refused goods per listing.
4. Profile editing, including for approved providers.
5. Admin list of all users and bookings, and a record of admin actions.
6. Database indexes, paging and chat limits.

**Future enhancements**
Nearby and map search, stops along a route, saved search alerts, traders posting shipment needs, ratings, driver logins, trip tracking, invoices, Tamil and Hindi, provider subscriptions, and a larger database if one server is not enough.

---

## 6. Testing

| Test | Result |
|---|---|
| `test/flow.test.js`: full booking flow | Pass |
| `test/flow.test.js`: driver contacts hidden from rival providers | Pass |
| `test/flow.test.js`: phone apps, safety tools and account deletion | Pass |
| GitHub: Android app built and used in an emulator | Pass on `403878d` |
| GitHub: iOS app built and opened in a simulator | Pass on `403878d` |
| Extra browser walk-through for this report (apply, approve, list, book, chat, edit, report) | Pass |
| **Failing tests** | **None.** The bugs above are in areas the tests do not cover. |

**Not tested:** real phones, iOS booking and chat, signed store builds, the live hosting setup, many users at once, Safari and Firefox, screen-reader use, and long-running use.
The repository has no automated browser tests for the web version, and no tests for bugs B1 to B12.

### Run it locally
Needs Node.js 22.13 or newer.
```
npm install
npm start        # then open http://localhost:3000
npm test
```
| Demo role | Email | Password |
|---|---|---|
| Admin | admin@cargospace.local | admin123 |
| Provider | provider@demo.in | demo123 |
| Trader | trader@demo.in | demo123 |

---

## 7. Final summary

**1. What it can do today.** Verified providers list spare space, traders find and reserve it without overbooking, and both sides call or chat. It runs in a browser and as Android and iOS test builds.

**2. What is incomplete.** Password reset, alerts outside the app, booking stages, payment tracking, document uploads, smarter search, hosting and store release.

**3. Biggest technical problems.** Weak checks on listing details (B3), live access that does not follow approval changes (B1, B2), driver phones reachable on closed or blocked listings (B5), space held by suspended traders (B4), and no backups.

**4. Most important next steps.** Fix B1 to B5, add password reset, go online with backups, then add alerts.

**5. Recommended order.** Keep the current code; no rebuild is needed.
1. Merge PR 2, so `main` stops being the old payment version.
2. Fix B1 to B5, each with a test.
3. Add password reset, change password and email verification. These need one email service.
4. Deploy with backups, and try it with a few real providers on one route.
5. Add email or push alerts.
6. Add booking stages and manual payment tracking.
7. Add date and weight filters, city names and cargo types.
8. Add document uploads and the wider admin screens.
9. Release on Google Play, then the App Store.
