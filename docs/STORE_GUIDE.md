# Putting CargoSpace on Google Play and the App Store

Costs and rules were checked on 27 December 2026. Work through the steps in order. Steps marked **You** need your identity, card or phone, so nobody else can do them.

| What | Cost | How long |
|---|---|---|
| Hosting on Render (server plus 1 GB disk) | about US$7.25 a month | under an hour |
| Google Play developer account | US$25 once | ID check, then a 14-day test |
| Apple Developer Program | US$99 a year | ID check, then app review |

## Step 1. Put the server online (You, first)

The phone apps need a server that is always on. Right now CargoSpace runs only on your computer.

1. Merge the pull requests on GitHub so the finished code is on `main`.
2. Sign up at [render.com](https://render.com) with your GitHub account and add a card.
3. Choose **New > Blueprint**, pick the CargoSpace repository and accept. The settings come from `render.yaml`.
4. Render asks for four values:
   - `ADMIN_EMAIL`: the email you will log in with as admin.
   - `ADMIN_PASSWORD`: a long private password. The server will not start with the demo one.
   - `SUPPORT_EMAIL`: shown publicly on the privacy and support pages. Use an address you read every day.
   - `OPERATOR_NAME`: your name or business name, shown on the same pages.
5. When it is live, open the address Render gives you (like `https://cargospace-xxxx.onrender.com`) and log in as admin.

The free Render plan does not work for this. It sleeps after 15 minutes and loses the database on every restart.

Once people install the apps, this address must not change. If you want your own domain, connect it now.

## Step 2. Tell the app builds where the server is

On GitHub open **Settings > Secrets and variables > Actions > Variables**, and add `CARGOSPACE_SERVER` with the address from step 1 and no `/` at the end.

## Step 3. Make accounts for the store reviewers

Both stores log in and try the app, so they must find something in it. On your live site:

1. Register a trader, for example `review-trader@yourdomain`.
2. Apply as a provider, for example `review-provider@yourdomain`, then approve it from your admin account.
3. As that provider, publish two or three trips with departure dates at least two months ahead.

## Step 4. Google Play

1. **You:** open an account at [play.google.com/console](https://play.google.com/console/signup). It costs US$25 once and needs a government ID and an Android phone. Prepaid cards are not accepted.
   - A **personal** account must run a closed test with at least **12 people who stay opted in for 14 days in a row** before it can publish.
   - An **organisation** account skips that test but needs a registered business.
2. **Make the signing key.** With Java installed, run this and keep the file and password safe:
   ```
   keytool -genkeypair -v -keystore upload.keystore -alias cargospace -keyalg RSA -keysize 2048 -validity 10000
   ```
   Never put this file in the repository.
3. **Add two GitHub secrets** under Settings > Secrets and variables > Actions:
   - `ANDROID_KEYSTORE_BASE64`: the file as text. In PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("upload.keystore")) | Set-Clipboard`
   - `ANDROID_KEYSTORE_PASSWORD`: the password you chose.
4. On GitHub open **Actions > Build for the app stores > Run workflow**. Download `google-play-bundle` when it finishes.
5. In Play Console create the app, fill in the listing below, upload the `.aab` file to **Closed testing** and invite your testers.
6. After 14 days, apply for production access and publish.

## Step 5. App Store

1. **You:** join the [Apple Developer Program](https://developer.apple.com/programs/enroll/) for US$99 a year. **In India this is only possible through the Apple Developer app on an iPhone, iPad or Mac**, so borrow one if you need to. If you join as an individual, your legal name is shown as the seller.
2. In App Store Connect, create an app with the bundle ID `app.cargospace.mobile`. You may need to register the ID first under Certificates, Identifiers & Profiles.
3. Under **Users and Access > Integrations**, create an App Store Connect API key with the Admin role and download the `.p8` file.
4. Add four GitHub secrets: `APPLE_TEAM_ID`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID`, and `APPLE_API_KEY` (the full text of the `.p8` file).
5. Run **Build for the app stores** with the iOS box ticked. You do not need a Mac. The build appears in App Store Connect under TestFlight.
6. Try it with TestFlight, fill in the listing below and submit it for review.

## What to enter in the store listings

- **Name:** CargoSpace. If it is taken, try "CargoSpace: Share Containers". Search both stores for it first.
- **Short description:** Find and book spare space in containers, trucks, rail and air cargo.
- **Category:** Business
- **Full description:**
  > CargoSpace helps small exporters and importers ship without paying for a full container. Search by route and date to find trucks, containers, wagons and air cargo with free space, including stops on the way. Ask for the space you need, and call the driver once they accept. Rate each other after the trip. Logistics providers are inspected before they can list space. No payment is taken in the app.
- **Privacy policy:** `https://your-address/privacy`
- **Support page:** `https://your-address/support`
- **Account deletion page (Google asks):** `https://your-address/delete-account`
- **Reviewer login:** the two accounts from step 3.
- **Note to reviewers:** "Traders register instantly. Providers are approved by an administrator after an inspection. Report is on every trip and chat, Block is in every chat, and Delete account is under Account. The app sells physical transport arranged between businesses and takes no payment."

**Data questions (Google "Data safety", Apple "App Privacy").** Collected and linked to the user, only to make the app work: name, email, phone number, address (providers), business and tax IDs (providers), messages, listings and bookings. Data is encrypted in transit and users can delete it. No location, contacts, photos, advertising or tracking. The other side of a confirmed booking sees the phone number.

**Age rating.** Answer yes to users being able to message each other.

## After launch

- Log in as admin every day and check **Reports**. The terms promise a review within 24 hours, and both stores expect it.
- `VERSION_CODE` rises by itself on every store build. Only the version people see needs typing in.
- Changes to the screens need a new store build. Server changes go live when you merge them.
- Copy the database (`/var/data/cargo.db`) somewhere safe from time to time.

## Permanent choice to confirm

The app's ID is `app.cargospace.mobile`. It can never change after the first upload to either store. To change it, do so before step 4.
