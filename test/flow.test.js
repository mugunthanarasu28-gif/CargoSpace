// End-to-end API test: provider application -> inspection -> approval -> listing -> trader booking -> payment -> chat.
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
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmp, 't.db'), PAYMENT_GATEWAY: 'mock', SEED_DEMO: '0', ADMIN_PASSWORD: 'adminpw' },
    stdio: 'pipe',
  });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => d.toString().includes('running on') && res());
    proc.stderr.on('data', (d) => process.stderr.write(d));
    setTimeout(() => rej(new Error('server did not start')), 8000);
  });
});
after(() => { proc.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('full booking flow', async () => {
  const admin = client(); const prov = client(); const trader = client(); const trader2 = client();

  // Provider applies with weak data, then fixes it.
  let r = await prov('/api/auth/apply-provider', { name: 'P', email: 'p@x.in', password: 'secret1', legal_name: 'P Logistics', modes: ['road'] });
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
    departure_date: dep, capacity_cbm: 60, capacity_kg: 9000, provider_used_cbm: 20, provider_used_kg: 3000, price_per_cbm: 1000 });
  assert.equal(r.status, 200);
  const cid = r.container.id;
  assert.equal(r.container.available_cbm, 40);

  // Traders register freely and see availability.
  r = await trader('/api/auth/register-trader', { name: 'T', email: 't@x.in', password: 'secret1' });
  assert.equal(r.status, 200);
  await trader2('/api/auth/register-trader', { name: 'T2', email: 't2@x.in', password: 'secret1' });

  // Live update reaches trader2 when trader books.
  const sock = io(BASE, { extraHeaders: { cookie: trader2.cookie() }, transports: ['websocket'] });
  await new Promise((res) => sock.on('connect', res));
  const updated = new Promise((res) => sock.on('container:update', (c) => c.id === cid && res(c)));

  r = await trader('/api/bookings', { container_id: cid, cbm: 30, weight_kg: 2000, cargo_description: 'Garments' });
  assert.equal(r.status, 200);
  assert.equal(r.booking.amount_paise, 30 * 1000 * 100);
  const bid = r.booking.id;
  const live = await updated;
  assert.equal(live.available_cbm, 10, 'hold reduces availability in real time');

  r = await trader2('/api/bookings', { container_id: cid, cbm: 15, weight_kg: 100, cargo_description: 'Spices' });
  assert.equal(r.status, 409, 'cannot overbook');

  // Forged payment is rejected; simulated gateway payment confirms.
  r = await trader(`/api/bookings/${bid}/verify`, { paymentId: 'x', signature: 'y' });
  assert.equal(r.status, 400);
  const sim = await trader(`/api/bookings/${bid}/mock-pay`, {});
  r = await trader(`/api/bookings/${bid}/verify`, sim);
  assert.equal(r.booking.status, 'confirmed');

  r = await prov('/api/provider/bookings');
  assert.equal(r.bookings.length, 1);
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

  [sock, tsock, psock].forEach((s) => s.close());
});
