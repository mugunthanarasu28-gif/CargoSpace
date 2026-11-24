require('./env').load();
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const { db, tx, seed } = require('./db');
const { assessProvider, MIN_APPROVAL_SCORE } = require('./quality');
const gateway = require('./payments');

const PORT = Number(process.env.PORT || 3000);
const HOLD_MINUTES = Number(process.env.HOLD_MINUTES || 15);
const MODES = ['rail', 'road', 'ship', 'air'];

seed();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Razorpay webhooks need the raw body for signature checks, so register before express.json().
app.post('/api/webhooks/razorpay', express.raw({ type: '*/*' }), (req, res) => {
  if (!gateway.verifyWebhook || !gateway.verifyWebhook(req.body, req.get('x-razorpay-signature'))) {
    return res.status(400).json({ error: 'Invalid signature' });
  }
  const event = JSON.parse(req.body.toString('utf8'));
  const payment = event?.payload?.payment?.entity;
  if (['payment.captured', 'order.paid'].includes(event.event) && payment?.order_id) {
    const b = db.prepare('SELECT * FROM bookings WHERE gateway_order_id = ?').get(payment.order_id);
    if (b) confirmBooking(b, payment.id);
  }
  res.json({ ok: true });
});

app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function userFromToken(token) {
  if (!token) return null;
  return db.prepare(`SELECT u.id,u.role,u.name,u.email,u.phone,u.company,u.trader_type,pp.status AS provider_status
    FROM sessions s JOIN users u ON u.id = s.user_id
    LEFT JOIN provider_profiles pp ON pp.user_id = u.id WHERE s.token = ?`).get(token) || null;
}

function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id) VALUES (?,?)').run(token, userId);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
}

app.use((req, _res, next) => { req.user = userFromToken(parseCookies(req.headers.cookie).sid); next(); });

const requireAuth = (req, _res, next) => (req.user ? next() : next(new HttpError(401, 'Please log in')));
const requireRole = (...roles) => (req, _res, next) =>
  !req.user ? next(new HttpError(401, 'Please log in'))
    : roles.includes(req.user.role) ? next() : next(new HttpError(403, 'Not allowed for your account type'));
const requireApprovedProvider = (req, _res, next) =>
  req.user?.role === 'provider' && req.user.provider_status === 'approved'
    ? next() : next(new HttpError(403, 'Your provider registration must be approved first'));
// Marketplace is visible to every registered trader, every approved provider and admins.
const canSeeMarket = (u) => u && (u.role !== 'provider' || u.provider_status === 'approved');
const requireMarket = (req, _res, next) => (canSeeMarket(req.user) ? next()
  : next(new HttpError(req.user ? 403 : 401, req.user ? 'Available once your registration is approved' : 'Please log in')));

function str(v, { required = false, max = 500, label = 'field' } = {}) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (required && !s) throw new HttpError(400, `${label} is required`);
  if (s.length > max) throw new HttpError(400, `${label} is too long`);
  return s;
}
function num(v, { min = 0, max = 1e9, label = 'value', required = true } = {}) {
  if ((v === undefined || v === null || v === '') && !required) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${label} must be a number between ${min} and ${max}`);
  return n;
}
function email(v) {
  const s = str(v, { required: true, max: 200, label: 'Email' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, 'Email looks invalid');
  return s;
}
function password(v) {
  const s = String(v || '');
  if (s.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  return s;
}
function emailFree(e) {
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) throw new HttpError(409, 'An account with this email already exists');
}

// ---------- availability ----------
const CONTAINER_SQL = `
SELECT c.*, u.company AS provider_company, u.name AS provider_name, pp.modes AS provider_modes,
  COALESCE((SELECT SUM(b.cbm) FROM bookings b WHERE b.container_id = c.id AND (b.status='confirmed'
     OR (b.status='pending_payment' AND b.hold_expires_at > datetime('now')))),0) AS booked_cbm,
  COALESCE((SELECT SUM(b.weight_kg) FROM bookings b WHERE b.container_id = c.id AND (b.status='confirmed'
     OR (b.status='pending_payment' AND b.hold_expires_at > datetime('now')))),0) AS booked_kg,
  (SELECT COUNT(*) FROM bookings b WHERE b.container_id = c.id AND b.status='confirmed') AS confirmed_bookings
FROM containers c JOIN users u ON u.id = c.provider_id LEFT JOIN provider_profiles pp ON pp.user_id = u.id`;

function shapeContainer(c) {
  if (!c) return null;
  const usedCbm = c.provider_used_cbm + c.booked_cbm;
  const usedKg = c.provider_used_kg + c.booked_kg;
  return {
    ...c,
    available_cbm: Math.max(0, +(c.capacity_cbm - usedCbm).toFixed(2)),
    available_kg: Math.max(0, +(c.capacity_kg - usedKg).toFixed(1)),
    fill_pct: Math.min(100, Math.round((usedCbm / c.capacity_cbm) * 100)),
  };
}
const getContainer = (id) => shapeContainer(db.prepare(`${CONTAINER_SQL} WHERE c.id = ?`).get(id));

function broadcastContainer(id) {
  const c = getContainer(id);
  if (c) io.to('market').emit('container:update', c);
}

// ---------- auth ----------
app.post('/api/auth/register-trader', wrap(async (req, res) => {
  const b = req.body || {};
  const e = email(b.email); emailFree(e);
  const traderType = ['exporter', 'importer', 'both'].includes(b.trader_type) ? b.trader_type : 'exporter';
  const r = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,trader_type) VALUES ('trader',?,?,?,?,?,?)`)
    .run(str(b.name, { required: true, label: 'Name', max: 120 }), e, str(b.phone, { max: 20 }),
      bcrypt.hashSync(password(b.password), 10), str(b.company, { max: 200 }), traderType);
  startSession(res, Number(r.lastInsertRowid));
  res.json({ ok: true });
}));

function providerFields(b) {
  const modes = (Array.isArray(b.modes) ? b.modes : String(b.modes || '').split(','))
    .map((m) => String(m).trim().toLowerCase()).filter((m) => MODES.includes(m));
  if (!modes.length) throw new HttpError(400, 'Pick at least one transport mode');
  return {
    legal_name: str(b.legal_name, { required: true, label: 'Legal name', max: 200 }),
    gstin: str(b.gstin, { max: 15 }).toUpperCase(),
    pan: str(b.pan, { max: 10 }).toUpperCase(),
    modes: [...new Set(modes)].join(','),
    address: str(b.address, { max: 400 }),
    city: str(b.city, { max: 100 }),
    state: str(b.state, { max: 100 }),
    pincode: str(b.pincode, { max: 6 }),
    fleet_details: str(b.fleet_details, { max: 2000 }),
    years_in_operation: num(b.years_in_operation, { min: 0, max: 200, label: 'Years in operation', required: false }),
    licence_no: str(b.licence_no, { max: 100 }),
    website: str(b.website, { max: 200 }),
  };
}

app.post('/api/auth/apply-provider', wrap(async (req, res) => {
  const b = req.body || {};
  const e = email(b.email); emailFree(e);
  const f = providerFields(b);
  const user = { phone: str(b.phone, { max: 20 }) };
  const q = assessProvider(f, user);
  const uid = tx(() => {
    const r = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company) VALUES ('provider',?,?,?,?,?)`)
      .run(str(b.name, { required: true, label: 'Contact name', max: 120 }), e, user.phone,
        bcrypt.hashSync(password(b.password), 10), str(b.company, { max: 200 }) || f.legal_name);
    const id = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO provider_profiles (user_id,legal_name,gstin,pan,modes,address,city,state,pincode,fleet_details,years_in_operation,licence_no,website,quality_score,quality_report)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, f.legal_name, f.gstin, f.pan, f.modes, f.address, f.city, f.state,
      f.pincode, f.fleet_details, f.years_in_operation, f.licence_no, f.website, q.score, JSON.stringify(q.checks));
    return id;
  });
  startSession(res, uid);
  io.to('admins').emit('admin:applications');
  res.json({ ok: true, quality: q });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const e = String(req.body?.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT id,password_hash FROM users WHERE email = ?').get(e);
  if (!u || !bcrypt.compareSync(String(req.body?.password || ''), u.password_hash)) throw new HttpError(401, 'Wrong email or password');
  startSession(res, u.id);
  res.json({ ok: true });
}));

app.post('/api/auth/logout', (req, res) => {
  const sid = parseCookies(req.headers.cookie).sid;
  if (sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(sid);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  if (!req.user) return res.json({ user: null, payment: gateway.publicConfig() });
  const out = { user: req.user, payment: gateway.publicConfig() };
  if (req.user.role === 'provider') {
    const p = db.prepare('SELECT * FROM provider_profiles WHERE user_id = ?').get(req.user.id);
    out.provider = { ...p, quality_report: JSON.parse(p.quality_report || '[]'), min_score: MIN_APPROVAL_SCORE };
  }
  res.json(out);
});

// ---------- provider: application ----------
app.put('/api/provider/application', requireRole('provider'), wrap(async (req, res) => {
  const cur = db.prepare('SELECT status FROM provider_profiles WHERE user_id = ?').get(req.user.id);
  if (!['submitted', 'changes_requested', 'rejected'].includes(cur.status)) throw new HttpError(409, 'Application can no longer be edited');
  const f = providerFields(req.body || {});
  const phone = str(req.body?.phone, { max: 20 }) || req.user.phone;
  const q = assessProvider(f, { phone });
  tx(() => {
    db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
    db.prepare(`UPDATE provider_profiles SET legal_name=?,gstin=?,pan=?,modes=?,address=?,city=?,state=?,pincode=?,fleet_details=?,
      years_in_operation=?,licence_no=?,website=?,quality_score=?,quality_report=?,status='submitted',submitted_at=datetime('now'),
      inspection_date=NULL,inspector=NULL,inspection_notes=NULL,inspection_passed=NULL,decision_note=NULL,decided_at=NULL WHERE user_id=?`)
      .run(f.legal_name, f.gstin, f.pan, f.modes, f.address, f.city, f.state, f.pincode, f.fleet_details, f.years_in_operation,
        f.licence_no, f.website, q.score, JSON.stringify(q.checks), req.user.id);
  });
  io.to('admins').emit('admin:applications');
  res.json({ ok: true, quality: q });
}));

// ---------- admin: inspection & approval ----------
app.get('/api/admin/providers', requireRole('admin'), (req, res) => {
  const rows = db.prepare(`SELECT pp.*, u.name, u.email, u.phone, u.company FROM provider_profiles pp JOIN users u ON u.id = pp.user_id
    ORDER BY CASE pp.status WHEN 'submitted' THEN 0 WHEN 'inspection_scheduled' THEN 1 WHEN 'changes_requested' THEN 2 ELSE 3 END, pp.submitted_at DESC`).all();
  res.json({ providers: rows.map((r) => ({ ...r, quality_report: JSON.parse(r.quality_report || '[]') })), min_score: MIN_APPROVAL_SCORE });
});

function getProfile(id) {
  const p = db.prepare('SELECT * FROM provider_profiles WHERE user_id = ?').get(Number(id));
  if (!p) throw new HttpError(404, 'Application not found');
  return p;
}
function notifyProvider(id) { io.to(`user:${id}`).emit('provider:status'); io.to('admins').emit('admin:applications'); }

app.post('/api/admin/providers/:id/schedule', requireRole('admin'), wrap(async (req, res) => {
  const p = getProfile(req.params.id);
  if (!['submitted', 'inspection_scheduled'].includes(p.status)) throw new HttpError(409, `Cannot schedule an inspection while ${p.status}`);
  const date = str(req.body?.inspection_date, { required: true, label: 'Inspection date', max: 20 });
  db.prepare(`UPDATE provider_profiles SET status='inspection_scheduled', inspection_date=?, inspector=? WHERE user_id=?`)
    .run(date, str(req.body?.inspector, { max: 120 }) || req.user.name, p.user_id);
  notifyProvider(p.user_id);
  res.json({ ok: true });
}));

app.post('/api/admin/providers/:id/inspection', requireRole('admin'), wrap(async (req, res) => {
  const p = getProfile(req.params.id);
  if (p.status !== 'inspection_scheduled') throw new HttpError(409, 'Schedule the inspection first');
  const passed = req.body?.passed === true || req.body?.passed === 'true' ? 1 : 0;
  db.prepare('UPDATE provider_profiles SET inspection_passed=?, inspection_notes=? WHERE user_id=?')
    .run(passed, str(req.body?.notes, { required: true, label: 'Inspection notes', max: 2000 }), p.user_id);
  notifyProvider(p.user_id);
  res.json({ ok: true });
}));

app.post('/api/admin/providers/:id/decision', requireRole('admin'), wrap(async (req, res) => {
  const p = getProfile(req.params.id);
  const decision = req.body?.decision;
  const note = str(req.body?.note, { max: 2000 });
  if (decision === 'approve') {
    if (p.inspection_passed !== 1) throw new HttpError(409, 'Approval needs a passed inspection');
    if (p.quality_score < MIN_APPROVAL_SCORE) throw new HttpError(409, `Data quality score ${p.quality_score} is below the minimum of ${MIN_APPROVAL_SCORE}; request changes instead`);
  }
  const status = { approve: 'approved', reject: 'rejected', changes: 'changes_requested' }[decision];
  if (!status) throw new HttpError(400, 'Decision must be approve, reject or changes');
  if (status !== 'approved' && !note) throw new HttpError(400, 'Add a note telling the provider why');
  db.prepare(`UPDATE provider_profiles SET status=?, decision_note=?, decided_at=datetime('now') WHERE user_id=?`).run(status, note, p.user_id);
  if (status !== 'approved') {
    db.prepare(`UPDATE containers SET status='closed' WHERE provider_id=? AND status='open'`).run(p.user_id);
  }
  notifyProvider(p.user_id);
  res.json({ ok: true });
}));

// ---------- marketplace ----------
app.get('/api/containers', requireMarket, (req, res) => {
  const where = ["c.status = 'open'", "c.departure_date >= date('now')", "pp.status = 'approved'"];
  const params = [];
  if (MODES.includes(req.query.mode)) { where.push('c.mode = ?'); params.push(req.query.mode); }
  if (req.query.origin) { where.push('c.origin LIKE ?'); params.push(`%${String(req.query.origin).slice(0, 80)}%`); }
  if (req.query.destination) { where.push('c.destination LIKE ?'); params.push(`%${String(req.query.destination).slice(0, 80)}%`); }
  let rows = db.prepare(`${CONTAINER_SQL} WHERE ${where.join(' AND ')} ORDER BY c.departure_date`).all(...params).map(shapeContainer);
  const minCbm = Number(req.query.min_cbm);
  if (minCbm > 0) rows = rows.filter((c) => c.available_cbm >= minCbm);
  res.json({ containers: rows });
});

app.get('/api/containers/:id', requireMarket, (req, res) => {
  const c = getContainer(Number(req.params.id));
  if (!c) throw new HttpError(404, 'Container not found');
  res.json({ container: c });
});

// ---------- provider: containers ----------
function containerFields(b) {
  if (!MODES.includes(b.mode)) throw new HttpError(400, 'Mode must be rail, road, ship or air');
  const f = {
    code: str(b.code, { required: true, label: 'Container / vehicle ID', max: 40 }).toUpperCase(),
    mode: b.mode,
    container_type: str(b.container_type, { required: true, label: 'Container type', max: 60 }),
    origin: str(b.origin, { required: true, label: 'Origin', max: 120 }),
    destination: str(b.destination, { required: true, label: 'Destination', max: 120 }),
    departure_date: str(b.departure_date, { required: true, label: 'Departure date', max: 10 }),
    arrival_date: str(b.arrival_date, { max: 10 }) || null,
    capacity_cbm: num(b.capacity_cbm, { min: 0.1, max: 10000, label: 'Capacity (CBM)' }),
    capacity_kg: num(b.capacity_kg, { min: 1, max: 1e6, label: 'Capacity (kg)' }),
    provider_used_cbm: num(b.provider_used_cbm ?? 0, { min: 0, max: 10000, label: 'Already filled (CBM)' }),
    provider_used_kg: num(b.provider_used_kg ?? 0, { min: 0, max: 1e6, label: 'Already filled (kg)' }),
    price_per_cbm: num(b.price_per_cbm, { min: 1, max: 1e7, label: 'Price per CBM' }),
    notes: str(b.notes, { max: 500 }) || null,
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.departure_date)) throw new HttpError(400, 'Departure date must be YYYY-MM-DD');
  if (f.provider_used_cbm > f.capacity_cbm) throw new HttpError(400, 'Filled space cannot exceed capacity');
  return f;
}

app.get('/api/provider/containers', requireApprovedProvider, (req, res) => {
  res.json({ containers: db.prepare(`${CONTAINER_SQL} WHERE c.provider_id = ? ORDER BY c.departure_date DESC`).all(req.user.id).map(shapeContainer) });
});

app.post('/api/provider/containers', requireApprovedProvider, wrap(async (req, res) => {
  const f = containerFields(req.body || {});
  const r = db.prepare(`INSERT INTO containers (provider_id,code,mode,container_type,origin,destination,departure_date,arrival_date,capacity_cbm,capacity_kg,provider_used_cbm,provider_used_kg,price_per_cbm,notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, f.code, f.mode, f.container_type, f.origin, f.destination, f.departure_date,
    f.arrival_date, f.capacity_cbm, f.capacity_kg, f.provider_used_cbm, f.provider_used_kg, f.price_per_cbm, f.notes);
  const id = Number(r.lastInsertRowid);
  broadcastContainer(id);
  res.json({ container: getContainer(id) });
}));

app.patch('/api/provider/containers/:id', requireApprovedProvider, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const cur = getContainer(id);
  if (!cur || cur.provider_id !== req.user.id) throw new HttpError(404, 'Container not found');
  const b = req.body || {};
  const merged = containerFields({ ...cur, ...b });
  const status = ['open', 'closed', 'departed'].includes(b.status) ? b.status : cur.status;
  if (merged.provider_used_cbm + cur.booked_cbm > merged.capacity_cbm + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_cbm} CBM; capacity cannot drop below that`);
  if (merged.provider_used_kg + cur.booked_kg > merged.capacity_kg + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_kg} kg; capacity cannot drop below that`);
  db.prepare(`UPDATE containers SET code=?,mode=?,container_type=?,origin=?,destination=?,departure_date=?,arrival_date=?,capacity_cbm=?,capacity_kg=?,
    provider_used_cbm=?,provider_used_kg=?,price_per_cbm=?,notes=?,status=?,updated_at=datetime('now') WHERE id=?`)
    .run(merged.code, merged.mode, merged.container_type, merged.origin, merged.destination, merged.departure_date, merged.arrival_date,
      merged.capacity_cbm, merged.capacity_kg, merged.provider_used_cbm, merged.provider_used_kg, merged.price_per_cbm, merged.notes, status, id);
  broadcastContainer(id);
  res.json({ container: getContainer(id) });
}));

app.get('/api/provider/bookings', requireApprovedProvider, (req, res) => {
  res.json({ bookings: db.prepare(`SELECT b.*, c.code, c.origin, c.destination, c.departure_date, u.name AS trader_name, u.company AS trader_company, u.phone AS trader_phone, u.id AS trader_user_id
    FROM bookings b JOIN containers c ON c.id = b.container_id JOIN users u ON u.id = b.trader_id
    WHERE c.provider_id = ? AND b.status IN ('confirmed','pending_payment') ORDER BY b.created_at DESC`).all(req.user.id) });
});

// ---------- bookings & payment ----------
app.post('/api/bookings', requireRole('trader'), wrap(async (req, res) => {
  const b = req.body || {};
  const containerId = Number(b.container_id);
  const cbm = num(b.cbm, { min: 0.1, max: 10000, label: 'Space (CBM)' });
  const kg = num(b.weight_kg, { min: 1, max: 1e6, label: 'Weight (kg)' });
  const desc = str(b.cargo_description, { required: true, label: 'Cargo description', max: 500 });

  const booking = tx(() => {
    const c = getContainer(containerId);
    if (!c || c.status !== 'open') throw new HttpError(404, 'This container is not open for booking');
    if (c.departure_date < new Date().toISOString().slice(0, 10)) throw new HttpError(409, 'This container has already departed');
    if (cbm > c.available_cbm) throw new HttpError(409, `Only ${c.available_cbm} CBM is available now`);
    if (kg > c.available_kg) throw new HttpError(409, `Only ${c.available_kg} kg of weight capacity is available now`);
    const amountPaise = Math.round(cbm * c.price_per_cbm * 100);
    const r = db.prepare(`INSERT INTO bookings (container_id,trader_id,cbm,weight_kg,cargo_description,amount_paise,hold_expires_at,gateway)
      VALUES (?,?,?,?,?,?,datetime('now', ?),?)`).run(containerId, req.user.id, cbm, kg, desc, amountPaise, `+${HOLD_MINUTES} minutes`, gateway.name);
    return db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(r.lastInsertRowid));
  });
  broadcastContainer(containerId);

  try {
    const { orderId } = await gateway.createOrder({ amountPaise: booking.amount_paise, receipt: `bk_${booking.id}`, notes: { booking_id: String(booking.id) } });
    db.prepare('UPDATE bookings SET gateway_order_id = ? WHERE id = ?').run(orderId, booking.id);
    res.json({ booking: { ...booking, gateway_order_id: orderId }, payment: { ...gateway.publicConfig(), orderId, amountPaise: booking.amount_paise, currency: 'INR' } });
  } catch (e) {
    db.prepare(`UPDATE bookings SET status='cancelled' WHERE id = ?`).run(booking.id);
    broadcastContainer(containerId);
    throw new HttpError(502, `Could not start payment: ${e.message}`);
  }
}));

function myBooking(req) {
  const b = db.prepare('SELECT * FROM bookings WHERE id = ? AND trader_id = ?').get(Number(req.params.id), req.user.id);
  if (!b) throw new HttpError(404, 'Booking not found');
  return b;
}

// Marks a booking paid. If the hold already lapsed, confirm only if the space is still free.
function confirmBooking(b, paymentId) {
  const result = tx(() => {
    const cur = db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id);
    if (cur.status === 'confirmed') return { ok: true, already: true };
    if (cur.status === 'expired' || cur.status === 'cancelled') {
      const c = getContainer(cur.container_id);
      if (cur.cbm > c.available_cbm || cur.weight_kg > c.available_kg) {
        db.prepare('UPDATE bookings SET gateway_payment_id=? WHERE id=?').run(paymentId, cur.id);
        return { ok: false, message: 'Your hold expired and the space was taken. The payment will be refunded.' };
      }
    }
    db.prepare(`UPDATE bookings SET status='confirmed', gateway_payment_id=?, paid_at=datetime('now') WHERE id=?`).run(paymentId, cur.id);
    return { ok: true };
  });
  broadcastContainer(b.container_id);
  if (result.ok) {
    const c = db.prepare('SELECT provider_id FROM containers WHERE id = ?').get(b.container_id);
    io.to(`user:${c.provider_id}`).emit('booking:new', { bookingId: b.id });
    io.to(`user:${b.trader_id}`).emit('booking:update', { bookingId: b.id });
  }
  return result;
}

app.post('/api/bookings/:id/verify', requireRole('trader'), wrap(async (req, res) => {
  const b = myBooking(req);
  const { paymentId, signature } = req.body || {};
  if (!gateway.verifyPayment({ orderId: b.gateway_order_id, paymentId, signature })) throw new HttpError(400, 'Payment could not be verified');
  const r = confirmBooking(b, paymentId);
  if (!r.ok) throw new HttpError(409, r.message);
  res.json({ ok: true, booking: db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id) });
}));

// Development-only stand-in for the gateway's checkout popup.
app.post('/api/bookings/:id/mock-pay', requireRole('trader'), wrap(async (req, res) => {
  if (gateway.name !== 'mock') throw new HttpError(404, 'Not available');
  const b = myBooking(req);
  res.json(gateway.simulatePayment(b.gateway_order_id));
}));

app.post('/api/bookings/:id/cancel', requireRole('trader'), wrap(async (req, res) => {
  const b = myBooking(req);
  if (b.status !== 'pending_payment') throw new HttpError(409, 'Only unpaid bookings can be cancelled here; message the provider for paid ones');
  db.prepare(`UPDATE bookings SET status='cancelled' WHERE id=?`).run(b.id);
  broadcastContainer(b.container_id);
  res.json({ ok: true });
}));

app.get('/api/bookings', requireRole('trader'), (req, res) => {
  res.json({ bookings: db.prepare(`SELECT b.*, c.code, c.mode, c.container_type, c.origin, c.destination, c.departure_date, c.provider_id, u.company AS provider_company
    FROM bookings b JOIN containers c ON c.id = b.container_id JOIN users u ON u.id = c.provider_id
    WHERE b.trader_id = ? ORDER BY b.created_at DESC`).all(req.user.id) });
});

// Release holds whose payment window has passed.
setInterval(() => {
  const lapsed = db.prepare(`SELECT id, container_id FROM bookings WHERE status='pending_payment' AND hold_expires_at <= datetime('now')`).all();
  if (!lapsed.length) return;
  db.prepare(`UPDATE bookings SET status='expired' WHERE status='pending_payment' AND hold_expires_at <= datetime('now')`).run();
  new Set(lapsed.map((l) => l.container_id)).forEach(broadcastContainer);
}, 20000).unref();

// ---------- chat ----------
function convoFor(user, id) {
  const c = db.prepare('SELECT * FROM conversations WHERE id = ?').get(Number(id));
  if (!c || (c.trader_id !== user.id && c.provider_id !== user.id)) throw new HttpError(404, 'Conversation not found');
  return c;
}

app.get('/api/conversations', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT cv.*, t.name AS trader_name, t.company AS trader_company, p.name AS provider_name, p.company AS provider_company,
      ct.code AS container_code,
      (SELECT body FROM messages m WHERE m.conversation_id = cv.id ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.sender_id != ? AND m.read_at IS NULL) AS unread
    FROM conversations cv JOIN users t ON t.id = cv.trader_id JOIN users p ON p.id = cv.provider_id
    LEFT JOIN containers ct ON ct.id = cv.container_id
    WHERE cv.trader_id = ? OR cv.provider_id = ? ORDER BY COALESCE(cv.last_message_at, cv.created_at) DESC`).all(req.user.id, req.user.id, req.user.id);
  res.json({ conversations: rows });
});

// Traders start chats with providers; approved providers can start chats with traders who booked them.
app.post('/api/conversations', requireMarket, wrap(async (req, res) => {
  let traderId; let providerId;
  const containerId = req.body?.container_id ? Number(req.body.container_id) : null;
  if (req.user.role === 'trader') {
    traderId = req.user.id;
    providerId = Number(req.body?.provider_id);
    const ok = db.prepare(`SELECT 1 FROM users u JOIN provider_profiles pp ON pp.user_id=u.id WHERE u.id=? AND pp.status='approved'`).get(providerId);
    if (!ok) throw new HttpError(404, 'Provider not found');
  } else if (req.user.role === 'provider') {
    providerId = req.user.id;
    traderId = Number(req.body?.trader_id);
    if (!db.prepare(`SELECT 1 FROM users WHERE id=? AND role='trader'`).get(traderId)) throw new HttpError(404, 'Trader not found');
  } else throw new HttpError(403, 'Chat is between traders and providers');
  db.prepare('INSERT OR IGNORE INTO conversations (trader_id,provider_id,container_id) VALUES (?,?,?)').run(traderId, providerId, containerId);
  if (containerId) db.prepare('UPDATE conversations SET container_id=? WHERE trader_id=? AND provider_id=?').run(containerId, traderId, providerId);
  res.json({ conversation: db.prepare('SELECT * FROM conversations WHERE trader_id=? AND provider_id=?').get(traderId, providerId) });
}));

app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
  const c = convoFor(req.user, req.params.id);
  db.prepare(`UPDATE messages SET read_at=datetime('now') WHERE conversation_id=? AND sender_id!=? AND read_at IS NULL`).run(c.id, req.user.id);
  res.json({ messages: db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 200').all(c.id).reverse() });
});

function sendMessage(user, conversationId, body) {
  const c = convoFor(user, conversationId);
  const text = str(body, { required: true, label: 'Message', max: 2000 });
  const r = db.prepare('INSERT INTO messages (conversation_id,sender_id,body) VALUES (?,?,?)').run(c.id, user.id, text);
  db.prepare(`UPDATE conversations SET last_message_at=datetime('now') WHERE id=?`).run(c.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id=?').get(Number(r.lastInsertRowid));
  io.to(`user:${c.trader_id}`).to(`user:${c.provider_id}`).emit('chat:message', msg);
  return msg;
}

app.post('/api/conversations/:id/messages', requireAuth, wrap(async (req, res) => {
  res.json({ message: sendMessage(req.user, req.params.id, req.body?.body) });
}));

// ---------- realtime ----------
io.use((socket, next) => {
  socket.user = userFromToken(parseCookies(socket.handshake.headers.cookie).sid);
  return socket.user ? next() : next(new Error('unauthorised'));
});
io.on('connection', (socket) => {
  const u = socket.user;
  socket.join(`user:${u.id}`);
  if (canSeeMarket(u)) socket.join('market');
  if (u.role === 'admin') socket.join('admins');
  socket.on('chat:send', (data, ack) => {
    try { ack?.({ ok: true, message: sendMessage(u, data?.conversationId, data?.body) }); } catch (e) { ack?.({ ok: false, error: e.message }); }
  });
  socket.on('chat:typing', (data) => {
    try {
      const c = convoFor(u, data?.conversationId);
      io.to(`user:${c.trader_id === u.id ? c.provider_id : c.trader_id}`).emit('chat:typing', { conversationId: c.id });
    } catch { /* ignore */ }
  });
});

// ---------- errors & SPA fallback ----------
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
});

server.listen(PORT, () => console.log(`CargoSpace running on http://localhost:${PORT}`));
module.exports = { app, server };
