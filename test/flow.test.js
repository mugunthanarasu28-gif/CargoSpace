// End-to-end API test: provider application -> inspection -> approval -> listing -> trader booking -> contact details -> chat.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { io } = require('socket.io-client');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-'));
let proc;

function client() {
  let cookie = '';
  const call = async (p, body, method) => {
    const res = await fetch(BASE + p, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const data = await res.json();
    return { status: res.status, ...data };
  };
  call.cookie = () => cookie;
  return call;
}

before(async () => {
  proc = spawn(process.execPath, ['--no-warnings', 'src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmp, 't.db'), SEED_DEMO: '0', ADMIN_PASSWORD: 'adminpw' },
    stdio: 'pipe',
  });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => d.toString().includes('running on') && res());
    proc.stderr.on('data', (d) => process.stderr.write(d));
    setTimeout(() => rej(new Error('server did not start')), 8000).unref();
  });
});
after(() => { proc.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('full booking flow', async () => {
  const admin = client(); const prov = client(); const trader = client(); const trader2 = client();

  // Provider applies with weak data, then fixes it.
  let r = await prov('/api/auth/apply-provider', { name: 'P', email: 'p@x.in', password: 'secret1', accept_terms: true, legal_name: 'P Logistics', modes: ['road'] });
  assert.equal(r.status, 200);
  assert.ok(r.quality.score < 70, 'weak application scores low');
  r = await prov('/api/provider/containers');
  assert.equal(r.status, 403, 'unapproved provider cannot list containers');
  r = await prov('/api/containers');
  assert.equal(r.status, 403, 'unapproved provider cannot see the market');

  r = await admin('/api/auth/login', { email: 'admin@cargospace.local', password: 'adminpw' });
  assert.equal(r.status, 200);
  r = await admin('/api/admin/providers');
  const pid = r.providers[0].user_id;
  r = await admin(`/api/admin/providers/${pid}/decision`, { decision: 'approve' });
  assert.equal(r.status, 409, 'cannot approve without inspection');

  r = await prov('/api/provider/application', { legal_name: 'P Logistics Pvt Ltd', phone: '9876543210', gstin: '33ABCDE1234F1Z5', pan: 'ABCDE1234F',
    modes: ['road', 'rail'], address: '12 Main Road, Guindy', city: 'Chennai', state: 'Tamil Nadu', pincode: '600032',
    fleet_details: '10 x 32ft trucks and 2 rail rakes per month', years_in_operation: 5, licence_no: 'MTO-1234' }, 'PUT');
  assert.equal(r.quality.score, 100);

  r = await admin(`/api/admin/providers/${pid}/schedule`, { inspection_date: '2030-01-01', inspector: 'Insp' });
  assert.equal(r.status, 200);
  r = await admin(`/api/admin/providers/${pid}/inspection`, { passed: 'true', notes: 'Yard ok' });
  assert.equal(r.status, 200);
  r = await admin(`/api/admin/providers/${pid}/decision`, { decision: 'approve' });
  assert.equal(r.status, 200);

  // Provider lists a container: 60 CBM, 20 already filled.
  r = await prov('/api/auth/login', { email: 'p@x.in', password: 'secret1' });
  const dep = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  r = await prov('/api/provider/containers', { code: 'tn01ab1234', mode: 'road', container_type: '32ft', origin: 'Chennai', destination: 'Mumbai',
    departure_date: dep, capacity_cbm: 60, capacity_kg: 9000, provider_used_cbm: 20, provider_used_kg: 3000, price_per_cbm: 1000,
    driver_name: 'Murugan', driver_phone: '98765 05678', cargo_details: 'Cartons only' });
  assert.equal(r.status, 200);
  const cid = r.container.id;
  assert.equal(r.container.available_cbm, 40);

  // Traders register freely and see availability.
  r = await trader('/api/auth/register-trader', { name: 'T', email: 't@x.in', password: 'secret1', accept_terms: true });
  assert.equal(r.status, 200);
  await trader2('/api/auth/register-trader', { name: 'T2', email: 't2@x.in', password: 'secret1', accept_terms: true });

  // Live update reaches trader2 when trader books.
  const sock = io(BASE, { extraHeaders: { cookie: trader2.cookie() }, transports: ['websocket'] });
  await new Promise((res) => sock.on('connect', res));
  const updated = new Promise((res) => sock.on('container:update', (c) => c.id === cid && res(c)));

  r = await trader('/api/bookings', { container_id: cid, cbm: 30, weight_kg: 2000, cargo_description: 'Garments' });
  assert.equal(r.status, 400, 'a phone number is needed so the provider can call');
  r = await trader('/api/bookings', { container_id: cid, cbm: 30, weight_kg: 2000, cargo_description: 'Garments', contact_phone: '9123456780' });
  assert.equal(r.status, 200);
  assert.equal(r.booking.amount_paise, 30 * 1000 * 100);
  assert.equal(r.booking.status, 'pending', 'the provider answers first');
  assert.equal(r.booking.contact, null, 'no phone number before that');
  assert.ok(!('contact_phone' in (await trader(`/api/containers/${cid}`)).container));
  const bid = r.booking.id;
  r = await trader('/api/bookings', { container_id: cid, cbm: 1, weight_kg: 1, cargo_description: 'More', contact_phone: '9123456780' });
  assert.equal(r.status, 409, 'one waiting request per trip');
  r = await trader2('/api/bookings', { container_id: cid, cbm: 15, weight_kg: 100, cargo_description: 'Spices', contact_phone: '9123456781' });
  assert.equal(r.status, 200, 'waiting requests do not hold space');
  const second = r.booking.id;

  r = await prov('/api/provider/bookings');
  assert.equal(r.bookings.length, 2);
  assert.ok(!JSON.stringify(r).includes('9123456780'), 'the trader phone is hidden until accepted');
  assert.equal((await trader(`/api/bookings/${bid}/accept`, {})).status, 403, 'traders cannot accept their own request');
  r = await prov(`/api/bookings/${bid}/accept`, {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.booking.contact, { name: 'T', phone: '9123456780', company: '' });
  const live = await updated;
  assert.equal(live.available_cbm, 10, 'accepting reduces availability in real time');
  assert.ok(!('contact_phone' in live), 'live updates never carry phone numbers');
  r = await prov(`/api/bookings/${second}/accept`, {});
  assert.equal(r.status, 409, 'cannot accept more than fits');
  assert.equal((await prov(`/api/bookings/${second}/decline`, {})).status, 200);
  assert.equal((await prov(`/api/bookings/${second}/accept`, {})).status, 409, 'an answer is final');
  r = await trader('/api/bookings');
  assert.deepEqual(r.bookings[0].contact, { name: 'Murugan', phone: '98765 05678', company: 'P Logistics' });
  assert.equal((await trader(`/api/containers/${cid}`)).container.contact_phone, '98765 05678');
  assert.equal((await trader2('/api/bookings')).bookings[0].contact, null);
  assert.match((await trader('/api/notifications')).notifications[0].body, /accepted/);

  r = await prov(`/api/provider/containers/${cid}`, { capacity_cbm: 40 }, 'PATCH');
  assert.equal(r.status, 409, 'provider cannot shrink below booked space');

  // Chat both ways in real time.
  const tsock = io(BASE, { extraHeaders: { cookie: trader.cookie() }, transports: ['websocket'] });
  const psock = io(BASE, { extraHeaders: { cookie: prov.cookie() }, transports: ['websocket'] });
  await Promise.all([new Promise((res) => tsock.on('connect', res)), new Promise((res) => psock.on('connect', res))]);
  r = await trader('/api/conversations', { provider_id: pid, container_id: cid });
  const conv = r.conversation.id;
  const got = new Promise((res) => psock.on('chat:message', res));
  const ack = await new Promise((res) => tsock.emit('chat:send', { conversationId: conv, body: 'When is cut-off?' }, res));
  assert.ok(ack.ok);
  assert.equal((await got).body, 'When is cut-off?');
  r = await trader2(`/api/conversations/${conv}/messages`);
  assert.equal(r.status, 404, 'outsiders cannot read the chat');
  r = await prov('/api/conversations');
  assert.equal(r.conversations[0].unread, 1);

  // Only the two parties can cancel, and cancelling frees the space.
  r = await trader2(`/api/bookings/${bid}/cancel`, {});
  assert.equal(r.status, 404);
  const told = new Promise((res) => tsock.on('booking:cancelled', res));
  r = await prov(`/api/bookings/${bid}/cancel`, {});
  assert.equal(r.status, 200);
  assert.equal((await told).bookingId, bid);
  r = await trader2(`/api/containers/${cid}`);
  assert.equal(r.container.available_cbm, 40);

  [sock, tsock, psock].forEach((s) => s.close());
});

test('driver contacts are hidden from competing providers', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const rival = client(); const trader = client(); const owner = client();
  let r = await rival('/api/auth/apply-provider', { name: 'R', email: 'r@x.in', password: 'secret1', accept_terms: true, legal_name: 'Rival', modes: ['road'] });
  assert.equal(r.status, 200);
  const db = new DatabaseSync(path.join(tmp, 't.db'));
  db.exec("UPDATE provider_profiles SET status='approved' WHERE legal_name='Rival'");
  db.close();

  r = await rival('/api/containers');
  assert.equal(r.containers.length, 1);
  const rivalView = r.containers[0];
  for (const k of ['driver_name', 'driver_phone', 'contact_name', 'contact_phone']) assert.ok(!(k in rivalView), `${k} hidden`);
  await trader('/api/auth/login', { email: 't@x.in', password: 'secret1' });
  r = await trader('/api/containers');
  assert.equal(r.containers[0].contact_name, 'Murugan');
  assert.ok(!('contact_phone' in r.containers[0]), 'the phone comes with a confirmed booking');

  // Live updates follow the same rule.
  const sock = io(BASE, { extraHeaders: { cookie: rival.cookie() }, transports: ['websocket'] });
  await new Promise((res) => sock.on('connect', res));
  const update = new Promise((res) => sock.on('container:update', res));
  await owner('/api/auth/login', { email: 'p@x.in', password: 'secret1' });
  r = await owner(`/api/provider/containers/${rivalView.id}`, { driver_phone: '123' }, 'PATCH');
  assert.equal(r.status, 400, 'bad phone rejected');
  r = await owner(`/api/provider/containers/${rivalView.id}`, { driver_phone: '9000000001' }, 'PATCH');
  assert.equal(r.container.contact_phone, '9000000001');
  assert.ok(!('contact_phone' in (await update)));
  sock.close();
});

test('phone apps, safety tools and account deletion', async () => {
  const origin = 'https://localhost';
  const app = async (p, { token, body, method } = {}) => {
    const res = await fetch(BASE + p, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { Origin: origin, 'X-Client': 'app', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, ...(await res.json()) };
  };
  const reg = { name: 'App Trader', email: 'app@x.in', password: 'secret1', phone: '9123456789' };
  let r = await app('/api/auth/register-trader', { body: reg });
  assert.equal(r.status, 400, 'terms must be accepted');
  r = await app('/api/auth/register-trader', { body: { ...reg, accept_terms: 'true' } });
  assert.equal(r.status, 200);
  assert.match(r.token, /^[a-f0-9]{64}$/);
  assert.equal(r.headers.get('set-cookie'), null, 'apps use the token, not a cookie');
  assert.equal(r.headers.get('access-control-allow-origin'), origin);
  const { token } = r;
  const evil = await fetch(`${BASE}/api/me`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  const web = client();
  r = await web('/api/auth/login', { email: 'p@x.in', password: 'secret1' });
  assert.ok(!('token' in r), 'browsers never see the token');
  const { user: prov } = await web('/api/me');

  const sock = io(BASE, { auth: { token }, extraHeaders: { origin }, transports: ['websocket'] });
  await new Promise((res, rej) => { sock.on('connect', res); sock.on('connect_error', rej); });
  r = await app('/api/conversations', { token, body: { provider_id: prov.id } });
  const conv = r.conversation.id;
  let ack = await new Promise((res) => sock.emit('chat:send', { conversationId: conv, body: 'you bastard' }, res));
  assert.equal(ack.ok, false, 'abusive words are stopped');
  ack = await new Promise((res) => sock.emit('chat:send', { conversationId: conv, body: 'Can you take rapeseed oil from Scunthorpe?' }, res));
  assert.ok(ack.ok, 'ordinary words are not');

  // Report and block.
  r = await web('/api/me'); const traderId = (await web('/api/conversations')).conversations.find((c) => c.id === conv).trader_id;
  r = await web('/api/reports', { user_id: traderId, reason: 'spam', conversation_id: conv });
  assert.equal(r.status, 200);
  const stranger = client();
  await stranger('/api/auth/login', { email: 't2@x.in', password: 'secret1' });
  r = await stranger('/api/reports', { user_id: traderId, reason: 'spam', conversation_id: conv });
  assert.equal(r.status, 404, 'cannot attach a chat you are not in');
  const before = (await app('/api/containers', { token })).containers.length;
  assert.ok(before > 0);
  await web('/api/blocks', { user_id: traderId });
  assert.equal((await app('/api/containers', { token })).containers.length, 0, 'blocked users do not see the listings');
  ack = await new Promise((res) => sock.emit('chat:send', { conversationId: conv, body: 'hello?' }, res));
  assert.equal(ack.ok, false, 'blocked users cannot message');
  await web(`/api/blocks/${traderId}`, undefined, 'DELETE');

  // Admin reviews, suspends, and lifts the suspension.
  const admin = client();
  await admin('/api/auth/login', { email: 'admin@cargospace.local', password: 'adminpw' });
  r = await admin('/api/admin/reports');
  assert.equal(r.reports.length, 1);
  assert.equal(r.reports[0].messages.length, 1);
  assert.equal((await web('/api/admin/reports')).status, 403);
  const dropped = new Promise((res) => sock.on('disconnect', res));
  await admin(`/api/admin/users/${traderId}/suspend`, {});
  await dropped;
  assert.equal((await app('/api/bookings', { token })).status, 401);
  assert.equal((await app('/api/auth/login', { body: reg })).status, 403);
  await admin(`/api/admin/users/${traderId}/suspend`, { suspended: false });
  const again = (await app('/api/auth/login', { body: reg })).token;

  // Deleting an account frees its bookings and removes its data.
  const cid = (await app('/api/containers', { token: again })).containers[0].id;
  const free = async () => (await web(`/api/containers/${cid}`)).container.available_cbm;
  const start = await free();
  r = await app('/api/bookings', { token: again, body: { container_id: cid, cbm: 2, weight_kg: 10, cargo_description: 'Tea' } });
  assert.equal(r.status, 200);
  assert.equal((await web(`/api/bookings/${r.booking.id}/accept`, {})).status, 200);
  assert.equal(await free(), start - 2);
  assert.equal((await app('/api/account/delete', { token: again, body: { password: 'wrong' } })).status, 401);
  assert.equal((await app('/api/account/delete', { token: again, body: { password: 'secret1' } })).status, 200);
  assert.equal(await free(), start);
  assert.equal((await app('/api/auth/login', { body: reg })).status, 401);
  assert.equal((await web('/api/conversations')).conversations.some((c) => c.id === conv), false);
  for (const p of ['/privacy', '/terms', '/support', '/delete-account']) assert.equal((await fetch(BASE + p)).status, 200);
  sock.close();
});

test('trips with stops, search, instant booking, alerts and ratings', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const prov = client(); const a = client(); const b = client();
  await prov('/api/auth/login', { email: 'p@x.in', password: 'secret1' });
  for (const [c, n] of [[a, 'a'], [b, 'b']]) await c('/api/auth/register-trader', { name: n, email: `${n}@s.in`, password: 'secret1', accept_terms: true, phone: '9123456700' });
  assert.equal((await client()('/api/auth/register-trader', { name: 'z', email: 'z@s.in', password: 'secret1', accept_terms: true, phone: 'abc' })).status, 400);

  await a('/api/alerts', { origin: 'Bangalore', destination: 'Poona' });
  await b('/api/alerts', { origin: 'Pune', destination: 'Bangalore' });
  const base = { code: 'KA01', mode: 'road', container_type: 'truck', origin: 'Tiruppur', destination: 'Mumbai', departure_date: day(7), departure_time: '18:30', capacity_cbm: 10, capacity_kg: 1000,
    price_per_cbm: 1000, driver_name: 'D', driver_phone: '9876543210', instant_book: 1, stops: [{ place: 'Bengaluru', price_per_cbm: 400 }, { place: 'Pune', price_per_cbm: 900 }] };
  const post = (o) => prov('/api/provider/containers', { ...base, ...o });
  for (const [bad, why] of [[{ departure_date: '2027-99-99' }, 'impossible date'], [{ departure_date: '2020-01-01' }, 'past date'], [{ arrival_date: day(1) }, 'arrives before leaving'],
    [{ arrival_date: 'soon' }, 'not a date'], [{ provider_used_kg: 5000 }, 'overweight'], [{ mode: 'air' }, 'mode not approved'], [{ departure_time: '25:00' }, 'bad time'],
    [{ stops: [{ place: 'Pune', price_per_cbm: 1200 }] }, 'stop dearer than the full trip']]) assert.equal((await post(bad)).status, 400, why);
  let r = await post({});
  assert.equal(r.status, 200);
  const id = r.container.id;
  assert.match((await a('/api/notifications')).notifications[0].body, /Bengaluru to Pune/, 'alert matches part of a trip under another name');
  assert.equal((await b('/api/notifications')).notifications.length, 0, 'the other direction does not match');

  // Search finds the part that fits, with its own price.
  const find = async (q) => (await a(`/api/containers?${new URLSearchParams(q)}`)).containers.filter((c) => c.id === id);
  let [hit] = await find({ origin: 'bangalore', destination: 'pune', date: day(7) });
  assert.deepEqual([hit.match.from, hit.match.to, hit.match.price_per_cbm, hit.match.available_cbm], ['Bengaluru', 'Pune', 500, 10]);
  assert.equal((await find({ origin: 'pune', destination: 'bangalore' })).length, 0);
  assert.equal((await find({ date: day(8) })).length, 0);
  assert.equal((await find({ min_kg: 2000 })).length, 0);

  // Space is counted per leg: the first and last legs can both be full while the middle is free.
  const book = (c, from, to, cbm) => c('/api/bookings', { container_id: id, from_pos: from, to_pos: to, cbm, weight_kg: 10, cargo_description: 'x' });
  r = await book(a, 0, 1, 10);
  assert.equal(r.booking.status, 'confirmed', 'instant booking');
  assert.equal(r.booking.amount_paise, 10 * 400 * 100);
  assert.equal(r.booking.contact.phone, '9876543210');
  assert.equal((await book(b, 0, 2, 1)).status, 409, 'the first leg is full');
  assert.equal((await book(b, 1, 3, 10)).status, 200, 'the rest is free');
  assert.equal((await book(b, 2, 3, 0.1)).status, 409);
  for (const [f, t] of [[1, 1], [2, 1], [0, 9], [-1, 2], [0.5, 2]]) assert.equal((await book(b, f, t, 1)).status, 400);
  assert.equal((await prov(`/api/provider/containers/${id}`, { stops: [] }, 'PATCH')).status, 409, 'cannot change the route under a booking');
  assert.equal((await prov(`/api/provider/containers/${id}`, { departure_time: '20:00' }, 'PATCH')).status, 200);
  assert.match((await b('/api/notifications')).notifications[0].body, /departure changed/);

  // Providers reach only traders who asked them, and closed trips are private.
  const stranger = client();
  await stranger('/api/auth/login', { email: 't2@x.in', password: 'secret1' });
  await prov(`/api/provider/containers/${id}`, { status: 'closed' }, 'PATCH');
  assert.equal((await stranger(`/api/containers/${id}`)).status, 404);
  assert.equal((await a(`/api/containers/${id}`)).status, 200, 'people on the trip still see it');
  const { user: fresh } = await (async () => { const c = client(); await c('/api/auth/register-trader', { name: 'n', email: 'n@s.in', password: 'secret1', accept_terms: true }); return c('/api/me'); })();
  assert.equal((await prov('/api/conversations', { trader_id: fresh.id })).status, 404);
  assert.equal((await prov(`/api/users/${fresh.id}/profile`)).status, 404);

  // Ratings open once the trip has left and show after both sides rate.
  const mine = (await a('/api/bookings')).bookings[0];
  assert.equal((await a(`/api/bookings/${mine.id}/review`, { rating: 5 })).status, 409);
  const db = new DatabaseSync(path.join(tmp, 't.db'));
  db.prepare('UPDATE containers SET departure_date=? WHERE id=?').run(day(-2), id);
  assert.equal((await a(`/api/bookings/${mine.id}/cancel`, {})).status, 409, 'too late to cancel');
  assert.equal((await a(`/api/bookings/${mine.id}/review`, { rating: 9 })).status, 400);
  assert.equal((await a(`/api/bookings/${mine.id}/review`, { rating: 4, comment: 'On time' })).status, 200);
  assert.equal((await a(`/api/bookings/${mine.id}/review`, { rating: 1 })).status, 409, 'once only');
  const { user: p } = await prov('/api/me');
  assert.equal((await a(`/api/users/${p.id}/profile`)).profile.reviews, 0, 'hidden until both rate');
  assert.equal((await prov(`/api/bookings/${mine.id}/review`, { rating: 5 })).status, 200);
  r = await a(`/api/users/${p.id}/profile`);
  assert.deepEqual([r.profile.rating, r.profile.reviews, r.reviews[0].comment], [4, 1, 'On time']);
  assert.ok(!JSON.stringify(r).match(/phone|email|gstin/i));

  // Unanswered requests end by themselves; suspending a trader frees the space.
  const slow = (await post({ instant_book: 0, code: 'SLOW' })).container.id;
  r = await a('/api/bookings', { container_id: slow, cbm: 5, weight_kg: 1, cargo_description: 'x' });
  db.prepare("UPDATE bookings SET created_at=datetime('now','-25 hours') WHERE id=?").run(r.booking.id);
  assert.equal((await a('/api/bookings')).bookings[0].status, 'expired');
  assert.equal((await prov(`/api/bookings/${r.booking.id}/accept`, {})).status, 409);
  r = await a('/api/bookings', { container_id: slow, cbm: 5, weight_kg: 1, cargo_description: 'x' });
  await prov(`/api/bookings/${r.booking.id}/accept`, {});
  assert.equal((await b(`/api/containers/${slow}`)).container.available_cbm, 5);
  const admin = client();
  await admin('/api/auth/login', { email: 'admin@cargospace.local', password: 'adminpw' });
  await admin(`/api/admin/users/${(await a('/api/me')).user.id}/suspend`, {});
  assert.equal((await b(`/api/containers/${slow}`)).container.available_cbm, 10);

  // Live updates follow the approval at once.
  const rival = client();
  await rival('/api/auth/login', { email: 'r@x.in', password: 'secret1' });
  const rid = (await rival('/api/me')).user.id;
  const sock = io(BASE, { extraHeaders: { cookie: rival.cookie() }, transports: ['websocket'] });
  await new Promise((res) => sock.on('connect', res));
  let seen = 0; sock.on('container:update', () => { seen += 1; });
  const poke = async () => { await prov(`/api/provider/containers/${slow}`, { notes: String(Math.random()) }, 'PATCH'); await new Promise((res) => setTimeout(res, 150)); };
  await poke(); assert.equal(seen, 1);
  await admin(`/api/admin/providers/${rid}/decision`, { decision: 'reject', note: 'x' });
  await poke(); assert.equal(seen, 1, 'stops when approval is withdrawn');
  db.exec(`UPDATE provider_profiles SET inspection_passed=1, quality_score=100 WHERE user_id=${rid}`);
  await admin(`/api/admin/providers/${rid}/decision`, { decision: 'approve' });
  await poke(); assert.equal(seen, 2, 'starts when approved, without reconnecting');
  db.close(); sock.close();
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { cookie: 'sid=%' } })).status, 200, 'a broken cookie is ignored');
});
