// Public pages both app stores ask for: privacy policy, terms, support and account deletion.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const UPDATED = '27 December 2026';

module.exports = function pages(app) {
  const operator = esc(process.env.OPERATOR_NAME || 'the CargoSpace operator');
  const mail = process.env.SUPPORT_EMAIL ? esc(process.env.SUPPORT_EMAIL) : '';
  const contact = mail ? `<a href="mailto:${mail}">${mail}</a>` : '<b>(support email not set yet)</b>';

  const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · CargoSpace</title>
<link rel="icon" href="/icons/icon-192.png"><link rel="stylesheet" href="/styles.css"></head><body>
<header class="top"><div class="top-inner"><a class="logo" href="/">Cargo<span>Space</span></a></div></header>
<main class="legal"><div class="card"><h1>${title}</h1>${body}
<p class="small muted"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/delete-account">Delete account</a></p></div></main></body></html>`;

  const privacy = `
<p class="muted">Last updated ${UPDATED}. CargoSpace is run by ${operator}. Contact: ${contact}.</p>
<h2>What we collect</h2>
<ul>
<li><b>Account details:</b> name, email, phone number, company, trader type and a scrambled (hashed) password.</li>
<li><b>Provider applications:</b> legal name, GSTIN, PAN, address, licence number, fleet details, website, and inspection results.</li>
<li><b>Listings and bookings:</b> trip, container and cargo details, driver or contact name and phone number, space booked and your contact number.</li>
<li><b>Messages</b> you send in the app, reports you make about other users, ratings you give, and trip alerts you create.</li>
<li><b>Technical data:</b> your IP address is used briefly to limit repeated login attempts. Our hosting company may keep short-term server logs.</li>
</ul>
<p>We do not collect your location, contacts or photos, and the app has no advertising or tracking.</p>
<h2>How we use it</h2>
<p>To run your account, check providers before approval, show available space, connect traders with providers, and deal with abuse and support requests.</p>
<h2>Who can see it</h2>
<ul>
<li>Registered traders see each trip's driver or contact name. The phone number is shown only to traders with a confirmed booking. Other providers see neither.</li>
<li>When you ask for space, the provider sees your name, company, ratings and cargo details. They see your phone number once the booking is confirmed.</li>
<li>Our administrators can see provider applications, listings and reports. If a chat is reported, they can see its recent messages.</li>
<li>Our hosting company stores the data for us and must protect it. We do not sell your data.</li>
</ul>
<p>If you list a driver, make sure they agree to their name and number being shown.</p>
<h2>How long we keep it, and deleting it</h2>
<p>We keep your data while you have an account. You can delete the account at any time in the app under Account, or on the <a href="/delete-account">account deletion page</a>. This removes your profile, listings, bookings and messages from the live service straight away. Ratings you gave others stay, without your name. Backups held by our hosting company expire on its normal schedule.</p>
<h2>Your choices</h2>
<p>You can ask to see, correct or delete your data, withdraw consent, or raise a complaint by writing to ${contact}.</p>
<h2>Children</h2><p>CargoSpace is for businesses and is not meant for anyone under 18.</p>`;

  const terms = `
<p class="muted">Last updated ${UPDATED}. By creating an account you agree to these terms with ${operator}.</p>
<h2>What CargoSpace does</h2>
<p>CargoSpace lists spare cargo space and puts traders and logistics providers in touch. It is not the carrier, does not handle goods and does not take payment. Prices shown are estimates. The transport contract, price, payment, insurance and customs papers are between the trader and the provider.</p>
<h2>Your account</h2>
<p>You must be 18 or over, give accurate details and keep your password private. Provider approval shows that we inspected the provider and checked its details at that time. It is not a guarantee of service.</p>
<h2>What is not allowed</h2>
<ul><li>Illegal, dangerous or undeclared goods.</li><li>False listings or bookings.</li><li>Abusive, hateful, sexual, threatening or misleading content, or spam.</li><li>Using people's phone numbers for anything other than the shipment.</li></ul>
<p><b>There is no tolerance for abusive content or users.</b> You can report or block anyone in the app. We review reports within 24 hours and remove the content and the user when a report is valid.</p>
<h2>Ending your account</h2><p>You can delete your account at any time. We can suspend accounts that break these terms.</p>
<h2>Contact</h2><p>${contact}</p>`;

  const support = `
<p>For help with your account, a booking or a report, write to ${contact}.</p>
<p>For questions about a shipment, call or message the driver, provider or trader shown on the booking.</p>
<p>To report someone, open the chat or listing in the app and choose Report. To stop messages from them, choose Block.</p>`;

  const del = `
<p>Use this form to delete your <b>CargoSpace</b> account without the app. You can also do it in the app under <b>Account</b>.</p>
<p>This permanently deletes your profile, provider application, listings, bookings and messages. Open bookings are cancelled and the other party is told. It cannot be undone.</p>
<form id="f" class="stack"><label>Email<input name="email" type="email" required autocomplete="email"></label>
<label>Password<input name="password" type="password" required autocomplete="current-password"></label>
<p class="error" id="e"></p><button type="submit" class="danger">Delete my account</button></form>
<p class="small">Forgot your password? Write to ${contact} from your account's email address and we will delete it for you.</p>
<script src="/delete-account.js"></script>`;

  app.get('/privacy', (_q, r) => r.send(page('Privacy policy', privacy)));
  app.get('/terms', (_q, r) => r.send(page('Terms of use', terms)));
  app.get('/support', (_q, r) => r.send(page('Support', support)));
  app.get('/delete-account', (_q, r) => r.send(page('Delete your account', del)));
};
