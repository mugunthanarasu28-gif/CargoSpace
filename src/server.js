require('./env').load();
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const { db, tx, seed } = require('./db');
const { isAbusive } = require('./moderation');
const rateLimit = require('./ratelimit');
const { placeMatches } = require('./places');
const { today, hasLeft, isDate, niceDate } = require('./clock');
const { assessProvider, MIN_APPROVAL_SCORE } = require('./quality');

const PORT = Number(process.env.PORT || 3000);
const MODES = ['rail', 'road', 'ship', 'air'];

seed();

const app = express();
const server = http.createServer(app);
// The phone apps load their screens from inside the app, so their requests come from these fixed origins.
const APP_ORIGINS = ['https://localhost', 'capacitor://localhost'];
const io = new Server(server, { cors: { origin: APP_ORIGINS } });

if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (APP_ORIGINS.includes(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  return next();
});
app.get('/healthz', (_req, res) => { db.prepare('SELECT 1').get(); res.json({ ok: true }); });

app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));
require('./pages')(app);

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* not one of ours */ } }
  });
  return out;
}

function userFromToken(token) {
  if (!token) return null;
  return db.prepare(`SELECT u.id,u.role,u.name,u.email,u.phone,u.company,u.trader_type,u.terms_accepted_at IS NOT NULL AS terms_accepted,pp.status AS provider_status
    FROM sessions s JOIN users u ON u.id = s.user_id
    LEFT JOIN provider_profiles pp ON pp.user_id = u.id WHERE s.token = ? AND u.suspended_at IS NULL AND s.created_at > datetime('now','-30 day')`).get(token) || null;
}

// Browsers get an HttpOnly cookie. The phone apps cannot use one across origins, so they get the token itself.
function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id) VALUES (?,?)').run(token, userId);
  if (req.headers['x-client'] === 'app') return { token };
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${req.secure ? '; Secure' : ''}`);
  return {};
}
const bearer = (header) => (/^Bearer ([a-f0-9]{64})$/.exec(header || '') || [])[1];
const tokenOf = (req) => bearer(req.headers.authorization) || parseCookies(req.headers.cookie).sid;

app.use((req, _res, next) => { req.user = userFromToken(tokenOf(req)); next(); });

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
function phone(v, label) {
  const s = str(v, { required: true, max: 20, label });
  if (!/^\+?[\d\s-]+$/.test(s) || !/^\d{10,15}$/.test(s.replace(/\D/g, ''))) throw new HttpError(400, `${label} must be a phone number with 10 to 15 digits`);
  return s;
}
function emailFree(e) {
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) throw new HttpError(409, 'An account with this email already exists');
}

function clean(text) {
  if (isAbusive(text)) throw new HttpError(400, 'Please remove abusive words before posting');
  return text;
}
function mustAcceptTerms(b) {
  if (![true, 'true', 'on', '1'].includes(b.accept_terms)) throw new HttpError(400, 'Please accept the terms of use and privacy policy');
}
// Accounts made before the terms existed must accept them before posting anything.
const requireTerms = (req, _res, next) => (req.user?.terms_accepted ? next() : next(new HttpError(403, 'Please accept the terms of use first')));
const isBlocked = (a, b) => !!db.prepare('SELECT 1 FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)').get(a, b, b, a);
const authLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: Number(process.env.AUTH_RATE_LIMIT || 30) });

// ---------- availability ----------
const CONTAINER_SQL = `
SELECT c.*, u.company AS provider_company, u.name AS provider_name, pp.status AS provider_status,
  COALESCE(c.driver_name, u.name) AS contact_name, COALESCE(c.driver_phone, u.phone) AS contact_phone
FROM containers c JOIN users u ON u.id = c.provider_id LEFT JOIN provider_profiles pp ON pp.user_id = u.id`;
const stopsOf = db.prepare('SELECT place, price_per_cbm FROM stops WHERE container_id=? ORDER BY pos');
const loadsOf = db.prepare("SELECT from_pos, to_pos, cbm, weight_kg FROM bookings WHERE container_id=? AND status='confirmed'");

// Adds the route and the space left. Cargo can get on and off at stops, so space is worked out for each leg between them.
function shapeContainer(c) {
  if (!c) return null;
  const stops = stopsOf.all(c.id);
  const points = [{ place: c.origin, price: 0 }, ...stops.map((s) => ({ place: s.place, price: s.price_per_cbm })), { place: c.destination, price: c.price_per_cbm }];
  const legs = Array.from({ length: points.length - 1 }, () => ({ cbm: 0, kg: 0 }));
  for (const b of loadsOf.all(c.id)) {
    for (let k = b.from_pos; k < (b.to_pos ?? legs.length); k += 1) { legs[k].cbm += b.cbm; legs[k].kg += b.weight_kg; }
  }
  const out = { ...c, stops, points, legs, booked_cbm: Math.max(...legs.map((l) => l.cbm)), booked_kg: Math.max(...legs.map((l) => l.kg)) };
  const whole = segment(out, 0, legs.length);
  return {
    ...out,
    available_cbm: whole.available_cbm,
    available_kg: whole.available_kg,
    fill_pct: Math.min(100, Math.round(((c.capacity_cbm - whole.available_cbm) / c.capacity_cbm) * 100)),
  };
}
const getContainer = (id) => shapeContainer(db.prepare(`${CONTAINER_SQL} WHERE c.id = ?`).get(id));

// Price and free space for one part of a trip. The fullest leg on the way decides what fits.
function segment(c, from, to) {
  const part = c.legs.slice(from, to);
  return {
    from_pos: from,
    to_pos: to,
    from: c.points[from].place,
    to: c.points[to].place,
    price_per_cbm: +(c.points[to].price - c.points[from].price).toFixed(2),
    available_cbm: Math.max(0, +(c.capacity_cbm - c.provider_used_cbm - Math.max(...part.map((l) => l.cbm))).toFixed(2)),
    available_kg: Math.max(0, +(c.capacity_kg - c.provider_used_kg - Math.max(...part.map((l) => l.kg))).toFixed(1)),
  };
}

// The part of a trip that fits a search, or null. "Bengaluru to Pune" matches a Tiruppur to Mumbai truck that stops at both.
function matchRoute(c, origin, destination) {
  const last = c.points.length - 1;
  for (let i = 0; i < last; i += 1) {
    if (origin ? !placeMatches(c.points[i].place, origin) : i > 0) continue;
    if (!destination) return segment(c, i, last);
    for (let j = last; j > i; j -= 1) if (placeMatches(c.points[j].place, destination)) return segment(c, i, j);
  }
  return null;
}

// ---------- ratings ----------
const VISIBLE_REVIEW = `((SELECT COUNT(*) FROM reviews o WHERE o.booking_id = r.booking_id) > 1
  OR (SELECT MIN(o.created_at) FROM reviews o WHERE o.booking_id = r.booking_id) < datetime('now','-14 day'))`;
const ratingOf = (userId) => db.prepare(`SELECT ROUND(AVG(r.rating),1) AS rating, COUNT(*) AS reviews FROM reviews r WHERE r.subject_id=? AND ${VISIBLE_REVIEW}`).get(userId);

// ---------- who sees what ----------
// Phone numbers are shared once a booking is confirmed. Before that, people talk in the chat.
// Competing providers do not see the driver at all.
const hasBooking = (userId, containerId, status) => !!db.prepare(`SELECT 1 FROM bookings WHERE trader_id=? AND container_id=? ${status ? 'AND status=?' : ''}`)
  .get(...[userId, containerId, status].filter((x) => x !== undefined));
function withoutPhone(c) {
  const { driver_phone, contact_phone, ...rest } = c; // eslint-disable-line no-unused-vars
  return rest;
}
function withoutContact(c) {
  const { driver_name, contact_name, ...rest } = withoutPhone(c); // eslint-disable-line no-unused-vars
  return rest;
}
function containerFor(u, c) {
  const full = { ...c, ...ratingOf(c.provider_id) };
  if (u.role === 'admin' || c.provider_id === u.id) return full;
  if (u.role !== 'trader') return withoutContact(full);
  return hasBooking(u.id, c.id, 'confirmed') ? full : withoutPhone(full);
}
const isListed = (c) => c.status === 'open' && c.provider_status === 'approved' && !hasLeft(c);

function broadcastContainer(id) {
  const c = getContainer(id);
  if (!c) return;
  const owner = `user:${c.provider_id}`;
  const hidden = db.prepare('SELECT blocker_id AS id FROM blocks WHERE blocked_id=? UNION SELECT blocked_id FROM blocks WHERE blocker_id=?')
    .all(c.provider_id, c.provider_id).map((r) => `user:${r.id}`);
  io.to('market').to(owner).except(hidden).emit('container:update', withoutContact(c));
}

// Kept in a list, so people also see what happened while the app was closed.
function notify(userId, body, link) {
  db.prepare('INSERT INTO notifications (user_id,body,link) VALUES (?,?,?)').run(userId, body, link);
  io.to(`user:${userId}`).emit('notification', { body, link });
}
const routeOf = (c, b) => `${c.points[b.from_pos].place} to ${c.points[b.to_pos ?? c.points.length - 1].place}`;

// Ends bookings when an account is suspended or deleted, or two people block each other, and tells the other side.
function endBookings(list, status, reason) {
  for (const b of list) {
    const c = getContainer(b.container_id);
    if (!c) continue;
    db.prepare('UPDATE bookings SET status=? WHERE id=?').run(status, b.id);
    notify(b.tell, `${routeOf(c, b)}: ${reason}`, b.tell === c.provider_id ? '#/provider' : '#/bookings');
    broadcastContainer(c.id);
  }
}
const activeBookingsOf = (userId, statuses = "'pending','confirmed'") => db.prepare(`SELECT b.*, CASE WHEN b.trader_id=? THEN c.provider_id ELSE b.trader_id END AS tell
  FROM bookings b JOIN containers c ON c.id=b.container_id WHERE b.status IN (${statuses}) AND c.departure_date >= ? AND (b.trader_id=? OR c.provider_id=?)`).all(userId, today(), userId, userId);

// ---------- auth ----------
app.post('/api/auth/register-trader', authLimit, wrap(async (req, res) => {
  const b = req.body || {};
  mustAcceptTerms(b);
  const e = email(b.email); emailFree(e);
  const traderType = ['exporter', 'importer', 'both'].includes(b.trader_type) ? b.trader_type : 'exporter';
  const r = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,trader_type,terms_accepted_at) VALUES ('trader',?,?,?,?,?,?,datetime('now'))`)
    .run(clean(str(b.name, { required: true, label: 'Name', max: 120 })), e, b.phone ? phone(b.phone, 'Mobile') : '',
      bcrypt.hashSync(password(b.password), 10), clean(str(b.company, { max: 200 })), traderType);
  res.json({ ok: true, ...startSession(req, res, Number(r.lastInsertRowid)) });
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

app.post('/api/auth/apply-provider', authLimit, wrap(async (req, res) => {
  const b = req.body || {};
  mustAcceptTerms(b);
  const e = email(b.email); emailFree(e);
  const f = providerFields(b);
  const user = { phone: str(b.phone, { max: 20 }) };
  const q = assessProvider(f, user);
  const uid = tx(() => {
    const r = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,terms_accepted_at) VALUES ('provider',?,?,?,?,?,datetime('now'))`)
      .run(str(b.name, { required: true, label: 'Contact name', max: 120 }), e, user.phone,
        bcrypt.hashSync(password(b.password), 10), str(b.company, { max: 200 }) || f.legal_name);
    const id = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO provider_profiles (user_id,legal_name,gstin,pan,modes,address,city,state,pincode,fleet_details,years_in_operation,licence_no,website,quality_score,quality_report)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, f.legal_name, f.gstin, f.pan, f.modes, f.address, f.city, f.state,
      f.pincode, f.fleet_details, f.years_in_operation, f.licence_no, f.website, q.score, JSON.stringify(q.checks));
    return id;
  });
  io.to('admins').emit('admin:applications');
  res.json({ ok: true, quality: q, ...startSession(req, res, uid) });
}));

function checkPassword(b) {
  const e = String(b?.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT id,role,password_hash,suspended_at FROM users WHERE email = ?').get(e);
  if (!u || !bcrypt.compareSync(String(b?.password || ''), u.password_hash)) throw new HttpError(401, 'Wrong email or password');
  return u;
}

app.post('/api/auth/login', authLimit, wrap(async (req, res) => {
  const u = checkPassword(req.body);
  if (u.suspended_at) throw new HttpError(403, 'This account is suspended. Contact support for help.');
  res.json({ ok: true, ...startSession(req, res, u.id) });
}));

app.post('/api/auth/logout', (req, res) => {
  const sid = tokenOf(req);
  if (sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(sid);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  if (!req.user) return res.json({ user: null });
  const out = { user: req.user };
  if (req.user.role === 'provider') {
    const p = db.prepare('SELECT * FROM provider_profiles WHERE user_id = ?').get(req.user.id);
    out.provider = { ...p, quality_report: JSON.parse(p.quality_report || '[]'), min_score: MIN_APPROVAL_SCORE };
  }
  res.json(out);
});

// ---------- account: terms, blocking, reports, deletion (all required by the app stores) ----------
app.post('/api/me/accept-terms', requireAuth, (req, res) => {
  db.prepare("UPDATE users SET terms_accepted_at=datetime('now') WHERE id=?").run(req.user.id);
  res.json({ ok: true });
});

function disconnectUser(id) { io.in(`user:${id}`).disconnectSockets(true); }

function deleteAccount(user) {
  if (user.role === 'admin') throw new HttpError(403, 'The admin account cannot be deleted here');
  endBookings(activeBookingsOf(user.id), 'cancelled', 'cancelled because the other person deleted their account.');
  const listings = db.prepare('SELECT id FROM containers WHERE provider_id=?').all(user.id);
  db.prepare('DELETE FROM users WHERE id=?').run(user.id); // everything else follows through ON DELETE CASCADE
  disconnectUser(user.id);
  listings.forEach((l) => io.to('market').emit('container:removed', { id: l.id }));
  if (user.role === 'provider') io.to('admins').emit('admin:applications');
}

// Works with email and password so the public web page can use it without the app.
app.post('/api/account/delete', authLimit, wrap(async (req, res) => {
  const u = checkPassword({ email: req.body?.email || req.user?.email, password: req.body?.password });
  deleteAccount(u);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

function otherUser(req, id) {
  const u = db.prepare('SELECT id,role FROM users WHERE id=?').get(Number(id));
  if (!u || u.id === req.user.id || u.role === 'admin') throw new HttpError(404, 'User not found');
  return u;
}

app.get('/api/blocks', requireAuth, (req, res) => {
  res.json({ blocks: db.prepare('SELECT u.id, u.name, u.company FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=? ORDER BY b.created_at DESC').all(req.user.id) });
});
app.post('/api/blocks', requireAuth, wrap(async (req, res) => {
  const u = otherUser(req, req.body?.user_id);
  db.prepare('INSERT OR IGNORE INTO blocks (blocker_id,blocked_id) VALUES (?,?)').run(req.user.id, u.id);
  endBookings(activeBookingsOf(req.user.id, "'pending'").filter((b) => b.tell === u.id), 'cancelled', 'the request was withdrawn.');
  res.json({ ok: true });
}));
app.delete('/api/blocks/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?').run(req.user.id, Number(req.params.id));
  res.json({ ok: true });
});

const REPORT_REASONS = ['abuse', 'spam', 'fraud', 'false_listing', 'illegal_goods', 'other'];
app.post('/api/reports', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const u = otherUser(req, b.user_id);
  if (!REPORT_REASONS.includes(b.reason)) throw new HttpError(400, 'Pick a reason');
  const convo = b.conversation_id ? convoFor(req.user, b.conversation_id).id : null;
  const listing = b.container_id ? db.prepare('SELECT id FROM containers WHERE id=? AND provider_id=?').get(Number(b.container_id), u.id)?.id ?? null : null;
  db.prepare('INSERT INTO reports (reporter_id,reported_id,conversation_id,container_id,reason,details) VALUES (?,?,?,?,?,?)')
    .run(req.user.id, u.id, convo, listing, b.reason, str(b.details, { max: 1000 }) || null);
  io.to('admins').emit('admin:reports');
  res.json({ ok: true });
}));

app.get('/api/admin/reports', requireRole('admin'), (_req, res) => {
  const reports = db.prepare(`SELECT r.*, a.name AS reporter_name, u.name AS reported_name, u.company AS reported_company, u.email AS reported_email, u.role AS reported_role,
      u.suspended_at IS NOT NULL AS suspended, c.code AS container_code, c.cargo_details, c.notes AS container_notes
    FROM reports r JOIN users u ON u.id=r.reported_id LEFT JOIN users a ON a.id=r.reporter_id LEFT JOIN containers c ON c.id=r.container_id
    ORDER BY r.status, r.id DESC LIMIT 200`).all();
  const recent = db.prepare(`SELECT m.body, m.created_at, u.name AS sender FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=? ORDER BY m.id DESC LIMIT 20`);
  res.json({ reports: reports.map((r) => ({ ...r, messages: r.conversation_id ? recent.all(r.conversation_id).reverse() : [] })) });
});
app.post('/api/admin/reports/:id/resolve', requireRole('admin'), (req, res) => {
  db.prepare("UPDATE reports SET status='resolved' WHERE id=?").run(Number(req.params.id));
  res.json({ ok: true });
});
app.post('/api/admin/users/:id/suspend', requireRole('admin'), wrap(async (req, res) => {
  const u = otherUser(req, req.params.id);
  const suspend = req.body?.suspended !== false;
  const listings = db.prepare("SELECT id FROM containers WHERE provider_id=? AND status='open'").all(u.id);
  tx(() => {
    db.prepare(`UPDATE users SET suspended_at=${suspend ? "datetime('now')" : 'NULL'} WHERE id=?`).run(u.id);
    if (suspend) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
      db.prepare("UPDATE containers SET status='closed' WHERE provider_id=? AND status='open'").run(u.id);
    }
  });
  if (suspend) {
    endBookings(activeBookingsOf(u.id), 'cancelled', 'cancelled because the other account was suspended. Please make other arrangements.');
    disconnectUser(u.id);
    listings.forEach((l) => broadcastContainer(l.id));
  }
  res.json({ ok: true });
}));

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
    const open = db.prepare("SELECT id FROM containers WHERE provider_id=? AND status='open'").all(p.user_id);
    db.prepare(`UPDATE containers SET status='closed' WHERE provider_id=? AND status='open'`).run(p.user_id);
    endBookings(activeBookingsOf(p.user_id, "'pending'").filter((b) => b.trader_id === b.tell), 'declined', 'this provider cannot take bookings right now.');
    open.forEach((c) => broadcastContainer(c.id));
  }
  // Live updates follow the approval straight away, without waiting for a reconnect.
  const sockets = io.in(`user:${p.user_id}`);
  if (status === 'approved') sockets.socketsJoin('market'); else sockets.socketsLeave('market');
  notifyProvider(p.user_id);
  res.json({ ok: true });
}));

// ---------- marketplace ----------
app.get('/api/containers', requireMarket, (req, res) => {
  const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v).trim().slice(0, 80)]));
  const where = ["c.status = 'open'", 'c.departure_date >= ?', "pp.status = 'approved'",
    'NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id=? AND k.blocked_id=c.provider_id) OR (k.blocker_id=c.provider_id AND k.blocked_id=?))'];
  const params = [today(), req.user.id, req.user.id];
  if (MODES.includes(q.mode)) { where.push('c.mode = ?'); params.push(q.mode); }
  if (q.date) {
    if (!isDate(q.date)) throw new HttpError(400, 'Pick a valid date');
    where.push('c.departure_date = ?'); params.push(q.date);
  }
  const minCbm = Number(q.min_cbm) || 0;
  const minKg = Number(q.min_kg) || 0;
  const rows = db.prepare(`${CONTAINER_SQL} WHERE ${where.join(' AND ')} ORDER BY c.departure_date, c.departure_time IS NULL, c.departure_time`).all(...params)
    .filter((c) => !hasLeft(c)).map(shapeContainer)
    .map((c) => ({ ...c, match: matchRoute(c, q.origin, q.destination) }))
    .filter((c) => c.match && c.match.available_cbm >= minCbm && c.match.available_kg >= minKg);
  if (q.sort === 'price') rows.sort((a, b) => a.match.price_per_cbm - b.match.price_per_cbm);
  if (q.sort === 'space') rows.sort((a, b) => b.match.available_cbm - a.match.available_cbm);
  res.json({ containers: rows.map((c) => containerFor(req.user, c)) });
});

app.get('/api/containers/:id', requireMarket, (req, res) => {
  const c = getContainer(Number(req.params.id));
  const u = req.user;
  const mine = c && (u.role === 'admin' || c.provider_id === u.id || hasBooking(u.id, c.id, 'confirmed'));
  if (!c || !(mine || (isListed(c) && !isBlocked(u.id, c.provider_id)))) throw new HttpError(404, 'This trip is no longer available');
  res.json({ container: { ...containerFor(u, c), listed: isListed(c) } });
});

// What people check before they agree to a trip. No phone number or email here.
app.get('/api/users/:id/profile', requireMarket, (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare(`SELECT u.id, u.role, u.name, u.company, u.trader_type, u.created_at, pp.status AS provider_status, pp.city, pp.state, pp.modes, pp.fleet_details, pp.years_in_operation
    FROM users u LEFT JOIN provider_profiles pp ON pp.user_id=u.id WHERE u.id=? AND u.suspended_at IS NULL`).get(id);
  const linked = u && db.prepare('SELECT 1 FROM bookings b JOIN containers c ON c.id=b.container_id WHERE b.trader_id=? AND c.provider_id=?').get(id, req.user.id);
  const allowed = u && u.role !== 'admin' && (u.id === req.user.id || req.user.role === 'admin' || (u.role === 'provider' ? u.provider_status === 'approved' : linked));
  if (!allowed) throw new HttpError(404, 'Profile not found');
  const trips = db.prepare(`SELECT COUNT(*) AS n FROM bookings b JOIN containers c ON c.id=b.container_id WHERE b.status='confirmed' AND c.departure_date < ? AND (b.trader_id=? OR c.provider_id=?)`).get(today(), id, id).n;
  const reviews = db.prepare(`SELECT r.rating, r.comment, r.created_at, a.name AS author FROM reviews r LEFT JOIN users a ON a.id=r.author_id
    WHERE r.subject_id=? AND ${VISIBLE_REVIEW} ORDER BY r.id DESC LIMIT 30`).all(id);
  res.json({ profile: { ...u, verified: u.provider_status === 'approved', trips, ...ratingOf(id) }, reviews });
});

// ---------- trip alerts and notifications ----------
app.get('/api/alerts', requireRole('trader'), (req, res) => {
  res.json({ alerts: db.prepare('SELECT * FROM alerts WHERE user_id=? AND (date IS NULL OR date >= ?) ORDER BY id DESC').all(req.user.id, today()) });
});
app.post('/api/alerts', requireRole('trader'), wrap(async (req, res) => {
  const b = req.body || {};
  const origin = str(b.origin, { required: true, label: 'From', max: 80 });
  const destination = str(b.destination, { required: true, label: 'To', max: 80 });
  const date = str(b.date, { max: 10 }) || null;
  if (date && (!isDate(date) || date < today())) throw new HttpError(400, 'Pick a date from today onwards');
  if (db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE user_id=?').get(req.user.id).n >= 20) throw new HttpError(409, 'You can have up to 20 alerts. Delete one first.');
  if (!db.prepare('SELECT 1 FROM alerts WHERE user_id=? AND origin=? AND destination=? AND date IS ?').get(req.user.id, origin, destination, date)) {
    db.prepare('INSERT INTO alerts (user_id,origin,destination,date) VALUES (?,?,?,?)').run(req.user.id, origin, destination, date);
  }
  res.json({ ok: true });
}));
app.delete('/api/alerts/:id', requireRole('trader'), (req, res) => {
  db.prepare('DELETE FROM alerts WHERE id=? AND user_id=?').run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});
function sendAlerts(c) {
  const told = new Set();
  for (const a of db.prepare(`SELECT a.* FROM alerts a JOIN users u ON u.id=a.user_id WHERE u.suspended_at IS NULL AND (a.date IS NULL OR a.date=?)`).all(c.departure_date)) {
    if (told.has(a.user_id) || isBlocked(a.user_id, c.provider_id)) continue;
    const m = matchRoute(c, a.origin, a.destination);
    if (!m) continue;
    told.add(a.user_id);
    notify(a.user_id, `New trip from ${m.from} to ${m.to} on ${niceDate(c.departure_date)}`, `#/trip/${c.id}/${m.from_pos}/${m.to_pos}`);
  }
}

app.get('/api/notifications', requireAuth, (req, res) => {
  res.json({
    notifications: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user.id),
    unread: db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL').get(req.user.id).n,
  });
});
app.post('/api/notifications/read', requireAuth, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE user_id=? AND read_at IS NULL").run(req.user.id);
  res.json({ ok: true });
});

// ---------- provider: containers ----------
function saveStops(id, stops) {
  db.prepare('DELETE FROM stops WHERE container_id=?').run(id);
  stops.forEach((s, i) => db.prepare('INSERT INTO stops (container_id,pos,place,price_per_cbm) VALUES (?,?,?,?)').run(id, i + 1, s.place, s.price_per_cbm));
}

function containerFields(b, user, cur) {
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
    driver_name: str(b.driver_name, { required: true, label: 'Driver / contact name', max: 120 }),
    driver_phone: phone(b.driver_phone, 'Driver / contact phone'),
    cargo_details: str(b.cargo_details, { max: 500 }) || null,
    notes: str(b.notes, { max: 500 }) || null,
    departure_time: str(b.departure_time, { max: 5 }) || null,
    instant_book: [true, 1, '1', 'true', 'on'].includes(b.instant_book) ? 1 : 0,
  };
  const stops = (Array.isArray(b.stops) ? b.stops : []).map((s) => ({
    place: clean(str(s?.place, { required: true, label: 'Stop', max: 120 })),
    price_per_cbm: num(s?.price_per_cbm, { min: 1, max: 1e7, label: 'Price to the stop' }),
  }));
  if (stops.length > 8) throw new HttpError(400, 'A trip can have up to 8 stops');
  const prices = [0, ...stops.map((s) => s.price_per_cbm), f.price_per_cbm];
  if (prices.some((p, i) => i > 0 && p <= prices[i - 1])) throw new HttpError(400, 'Prices must go up along the route, with the full trip the highest');
  [f.code, f.container_type, f.origin, f.destination, f.driver_name, f.cargo_details, f.notes].forEach(clean);
  if (!isDate(f.departure_date)) throw new HttpError(400, 'Pick a valid departure date');
  if (f.departure_time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(f.departure_time)) throw new HttpError(400, 'Pick a valid departure time');
  // An old trip can still be edited, for example to close it, but not moved to a time that has passed.
  const moved = !cur || cur.departure_date !== f.departure_date || (cur.departure_time || null) !== f.departure_time;
  if (moved && hasLeft(f)) throw new HttpError(400, 'Departure must be in the future');
  if (f.arrival_date && (!isDate(f.arrival_date) || f.arrival_date < f.departure_date)) throw new HttpError(400, 'Arrival must be a valid date on or after departure');
  if (f.provider_used_cbm > f.capacity_cbm || f.provider_used_kg > f.capacity_kg) throw new HttpError(400, 'Filled space and weight cannot exceed capacity');
  const modes = db.prepare('SELECT modes FROM provider_profiles WHERE user_id=?').get(user.id).modes.split(',');
  if (!modes.includes(f.mode) && cur?.mode !== f.mode) throw new HttpError(400, `You are approved for ${modes.join(', ')} only`);
  return { f, stops };
}

app.get('/api/provider/containers', requireApprovedProvider, (req, res) => {
  res.json({ containers: db.prepare(`${CONTAINER_SQL} WHERE c.provider_id = ? ORDER BY c.departure_date DESC`).all(req.user.id).map(shapeContainer) });
});

app.post('/api/provider/containers', requireApprovedProvider, requireTerms, wrap(async (req, res) => {
  const { f, stops } = containerFields(req.body || {}, req.user);
  const id = tx(() => {
    const r = db.prepare(`INSERT INTO containers (provider_id,code,mode,container_type,origin,destination,departure_date,arrival_date,capacity_cbm,capacity_kg,provider_used_cbm,provider_used_kg,price_per_cbm,notes,driver_name,driver_phone,cargo_details,departure_time,instant_book)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, f.code, f.mode, f.container_type, f.origin, f.destination, f.departure_date,
    f.arrival_date, f.capacity_cbm, f.capacity_kg, f.provider_used_cbm, f.provider_used_kg, f.price_per_cbm, f.notes,
    f.driver_name, f.driver_phone, f.cargo_details, f.departure_time, f.instant_book);
    saveStops(Number(r.lastInsertRowid), stops);
    return Number(r.lastInsertRowid);
  });
  broadcastContainer(id);
  sendAlerts(getContainer(id));
  res.json({ container: getContainer(id) });
}));

app.patch('/api/provider/containers/:id', requireApprovedProvider, requireTerms, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const cur = getContainer(id);
  if (!cur || cur.provider_id !== req.user.id) throw new HttpError(404, 'Container not found');
  const b = req.body || {};
  const { f: merged, stops } = containerFields({ ...cur, ...b }, req.user, cur);
  const active = db.prepare("SELECT * FROM bookings WHERE container_id=? AND status IN ('pending','confirmed')").all(id);
  const route = (o, st, d) => JSON.stringify([o, ...st.map((s) => s.place), d]);
  if (active.length && route(merged.origin, stops, merged.destination) !== route(cur.origin, cur.stops, cur.destination)) {
    throw new HttpError(409, 'Traders have already asked for space on this route. Cancel their bookings first, or publish a new trip.');
  }
  const status = ['open', 'closed', 'departed'].includes(b.status) ? b.status : cur.status;
  if (merged.provider_used_cbm + cur.booked_cbm > merged.capacity_cbm + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_cbm} CBM; capacity cannot drop below that`);
  if (merged.provider_used_kg + cur.booked_kg > merged.capacity_kg + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_kg} kg; capacity cannot drop below that`);
  db.prepare(`UPDATE containers SET code=?,mode=?,container_type=?,origin=?,destination=?,departure_date=?,arrival_date=?,capacity_cbm=?,capacity_kg=?,
    provider_used_cbm=?,provider_used_kg=?,price_per_cbm=?,notes=?,driver_name=?,driver_phone=?,cargo_details=?,departure_time=?,instant_book=?,status=?,updated_at=datetime('now') WHERE id=?`)
    .run(merged.code, merged.mode, merged.container_type, merged.origin, merged.destination, merged.departure_date, merged.arrival_date,
      merged.capacity_cbm, merged.capacity_kg, merged.provider_used_cbm, merged.provider_used_kg, merged.price_per_cbm, merged.notes,
      merged.driver_name, merged.driver_phone, merged.cargo_details, merged.departure_time, merged.instant_book, status, id);
  saveStops(id, stops);
  if (merged.departure_date !== cur.departure_date || merged.departure_time !== cur.departure_time) {
    active.forEach((a) => notify(a.trader_id, `${routeOf(cur, a)}: departure changed to ${niceDate(merged.departure_date)}${merged.departure_time ? ` at ${merged.departure_time}` : ''}`, '#/bookings'));
  }
  broadcastContainer(id);
  res.json({ container: getContainer(id) });
}));

// A booking as each side sees it. Phone numbers appear only while it is confirmed.
function bookingFor(user, b) {
  const c = getContainer(b.container_id);
  const mine = b.trader_id === user.id;
  const other = db.prepare('SELECT id, name, company, phone FROM users WHERE id=?').get(mine ? c.provider_id : b.trader_id);
  const phoneNo = mine ? c.contact_phone : b.contact_phone || other.phone;
  return {
    ...b,
    contact_phone: undefined,
    from: c.points[b.from_pos].place,
    to: c.points[b.to_pos ?? c.points.length - 1].place,
    code: c.code,
    mode: c.mode,
    departure_date: c.departure_date,
    departure_time: c.departure_time,
    provider_id: c.provider_id,
    other: { id: other.id, name: other.name, company: other.company, ...ratingOf(other.id) },
    contact: b.status === 'confirmed' ? { name: mine ? c.contact_name : other.name, phone: phoneNo, company: other.company } : null,
    left: hasLeft(c),
    can_review: b.status === 'confirmed' && hasLeft(c) && !db.prepare('SELECT 1 FROM reviews WHERE booking_id=? AND author_id=?').get(b.id, user.id),
  };
}

// Requests nobody answered end after 24 hours, or when the trip leaves.
const REQUEST_HOURS = 24;
function expireRequests() {
  const late = db.prepare(`SELECT b.*, c.departure_date, c.departure_time, b.created_at < datetime('now','-${REQUEST_HOURS} hours') AS old
    FROM bookings b JOIN containers c ON c.id=b.container_id WHERE b.status='pending'`).all().filter((b) => b.old || hasLeft(b));
  endBookings(late.map((b) => ({ ...b, tell: b.trader_id })), 'expired', 'the provider did not answer in time. Try another trip.');
}
setInterval(expireRequests, 60 * 1000).unref();

app.get('/api/provider/bookings', requireApprovedProvider, (req, res) => {
  expireRequests();
  res.json({ bookings: db.prepare(`SELECT b.* FROM bookings b JOIN containers c ON c.id = b.container_id
    WHERE c.provider_id = ? AND b.status IN ('pending','confirmed') ORDER BY b.status DESC, c.departure_date, b.id`).all(req.user.id).map((b) => bookingFor(req.user, b)) });
});

// ---------- bookings (no online payment: trader and provider settle directly) ----------
app.post('/api/bookings', requireRole('trader'), requireTerms, wrap(async (req, res) => {
  const b = req.body || {};
  const containerId = Number(b.container_id);
  const cbm = num(b.cbm, { min: 0.1, max: 10000, label: 'Space (CBM)' });
  const kg = num(b.weight_kg, { min: 1, max: 1e6, label: 'Weight (kg)' });
  const desc = clean(str(b.cargo_description, { required: true, label: 'Cargo description', max: 500 }));
  const contactPhone = phone(b.contact_phone || req.user.phone, 'Your phone number');

  const { booking, c } = tx(() => {
    const trip = getContainer(containerId);
    if (!trip || !isListed(trip) || isBlocked(req.user.id, trip.provider_id)) throw new HttpError(404, 'This trip is no longer available');
    const last = trip.points.length - 1;
    const from = b.from_pos === undefined ? 0 : Number(b.from_pos);
    const to = b.to_pos === undefined ? last : Number(b.to_pos);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > last || from >= to) throw new HttpError(400, 'Pick where your cargo gets on and off');
    const part = segment(trip, from, to);
    if (cbm > part.available_cbm) throw new HttpError(409, `Only ${part.available_cbm} CBM is available now`);
    if (kg > part.available_kg) throw new HttpError(409, `Only ${part.available_kg} kg of weight capacity is available now`);
    if (db.prepare("SELECT 1 FROM bookings WHERE trader_id=? AND container_id=? AND status='pending'").get(req.user.id, containerId)) {
      throw new HttpError(409, 'You already have a request waiting on this trip');
    }
    const r = db.prepare(`INSERT INTO bookings (container_id,trader_id,from_pos,to_pos,cbm,weight_kg,cargo_description,contact_phone,amount_paise,status)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(containerId, req.user.id, from, to, cbm, kg, desc, contactPhone, Math.round(cbm * part.price_per_cbm * 100), trip.instant_book ? 'confirmed' : 'pending');
    return { c: trip, booking: db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(r.lastInsertRowid)) };
  });
  notify(c.provider_id, booking.status === 'confirmed'
    ? `${req.user.name} booked ${cbm} CBM from ${routeOf(c, booking)}`
    : `${req.user.name} asks for ${cbm} CBM from ${routeOf(c, booking)}. Please accept or decline.`, '#/provider');
  if (booking.status === 'confirmed') broadcastContainer(containerId);
  io.to(`user:${c.provider_id}`).emit('booking:changed');
  res.json({ booking: bookingFor(req.user, booking) });
}));

const bookingById = (id) => db.prepare('SELECT b.*, c.provider_id FROM bookings b JOIN containers c ON c.id = b.container_id WHERE b.id = ?').get(Number(id));

for (const answer of ['accept', 'decline']) {
  app.post(`/api/bookings/:id/${answer}`, requireApprovedProvider, requireTerms, wrap(async (req, res) => {
    expireRequests();
    const { b, c } = tx(() => {
      const row = bookingById(req.params.id);
      if (!row || row.provider_id !== req.user.id) throw new HttpError(404, 'Request not found');
      if (row.status !== 'pending') throw new HttpError(409, `This request is already ${row.status}`);
      const trip = getContainer(row.container_id);
      if (answer === 'accept') {
        const part = segment(trip, row.from_pos, row.to_pos);
        if (row.cbm > part.available_cbm || row.weight_kg > part.available_kg) throw new HttpError(409, `Not enough space left: ${part.available_cbm} CBM and ${part.available_kg} kg are free on this part of the trip`);
      }
      db.prepare('UPDATE bookings SET status=? WHERE id=?').run(answer === 'accept' ? 'confirmed' : 'declined', row.id);
      return { b: row, c: trip };
    });
    notify(b.trader_id, answer === 'accept' ? `${routeOf(c, b)}: your request was accepted. You can now call the driver.` : `${routeOf(c, b)}: your request was declined. Try another trip.`, '#/bookings');
    io.to(`user:${b.trader_id}`).emit('booking:changed');
    if (answer === 'accept') broadcastContainer(c.id);
    res.json({ booking: bookingFor(req.user, bookingById(b.id)) });
  }));
}

// Either side can cancel before the trip leaves, which frees the space again.
app.post('/api/bookings/:id/cancel', requireRole('trader', 'provider'), wrap(async (req, res) => {
  const b = bookingById(req.params.id);
  if (!b || ![b.trader_id, b.provider_id].includes(req.user.id)) throw new HttpError(404, 'Booking not found');
  if (!['pending', 'confirmed'].includes(b.status)) throw new HttpError(409, `This booking is already ${b.status}`);
  const c = getContainer(b.container_id);
  if (hasLeft(c)) throw new HttpError(409, 'This trip has already left');
  db.prepare(`UPDATE bookings SET status='cancelled' WHERE id=?`).run(b.id);
  broadcastContainer(b.container_id);
  const other = req.user.id === b.trader_id ? b.provider_id : b.trader_id;
  notify(other, `${routeOf(c, b)}: ${req.user.name} cancelled the booking`, other === b.provider_id ? '#/provider' : '#/bookings');
  io.to(`user:${other}`).emit('booking:cancelled', { bookingId: b.id, code: c.code });
  res.json({ ok: true });
}));

app.get('/api/bookings', requireRole('trader'), (req, res) => {
  expireRequests();
  res.json({ bookings: db.prepare('SELECT * FROM bookings WHERE trader_id = ? ORDER BY id DESC LIMIT 200').all(req.user.id).map((b) => bookingFor(req.user, b)) });
});

app.post('/api/bookings/:id/review', requireRole('trader', 'provider'), requireTerms, wrap(async (req, res) => {
  const b = bookingById(req.params.id);
  if (!b || ![b.trader_id, b.provider_id].includes(req.user.id)) throw new HttpError(404, 'Booking not found');
  if (!bookingFor(req.user, b).can_review) throw new HttpError(409, 'You can rate once, after the trip has left');
  const rating = num(req.body?.rating, { min: 1, max: 5, label: 'Rating' });
  if (!Number.isInteger(rating)) throw new HttpError(400, 'Rating must be 1 to 5 stars');
  const other = req.user.id === b.trader_id ? b.provider_id : b.trader_id;
  db.prepare('INSERT INTO reviews (booking_id,author_id,subject_id,rating,comment) VALUES (?,?,?,?,?)')
    .run(b.id, req.user.id, other, rating, clean(str(req.body?.comment, { max: 500 })) || null);
  notify(other, `${req.user.name} rated your trip together. Rate them too to see it.`, other === b.provider_id ? '#/provider' : '#/bookings');
  res.json({ ok: true });
}));

// ---------- chat ----------
function convoFor(user, id) {
  const c = db.prepare('SELECT * FROM conversations WHERE id = ?').get(Number(id));
  if (!c || (c.trader_id !== user.id && c.provider_id !== user.id)) throw new HttpError(404, 'Conversation not found');
  return c;
}

app.get('/api/conversations', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT cv.*, t.name AS trader_name, t.company AS trader_company, p.name AS provider_name, p.company AS provider_company,
      ct.code AS container_code,
      EXISTS (SELECT 1 FROM blocks k WHERE k.blocker_id = ? AND k.blocked_id IN (cv.trader_id, cv.provider_id)) AS blocked_by_me,
      (SELECT body FROM messages m WHERE m.conversation_id = cv.id ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.sender_id != ? AND m.read_at IS NULL) AS unread
    FROM conversations cv JOIN users t ON t.id = cv.trader_id JOIN users p ON p.id = cv.provider_id
    LEFT JOIN containers ct ON ct.id = cv.container_id
    WHERE cv.trader_id = ? OR cv.provider_id = ? ORDER BY COALESCE(cv.last_message_at, cv.created_at) DESC`).all(req.user.id, req.user.id, req.user.id, req.user.id);
  res.json({ conversations: rows });
});

// Traders start chats with providers; approved providers can start chats with traders who asked them for space.
app.post('/api/conversations', requireMarket, requireTerms, wrap(async (req, res) => {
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
    if (!db.prepare('SELECT 1 FROM bookings b JOIN containers c ON c.id=b.container_id WHERE b.trader_id=? AND c.provider_id=?').get(traderId, providerId)) throw new HttpError(404, 'Trader not found');
  } else throw new HttpError(403, 'Chat is between traders and providers');
  if (isBlocked(traderId, providerId)) throw new HttpError(403, 'Messages with this user are blocked');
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
  const me = db.prepare('SELECT terms_accepted_at, suspended_at FROM users WHERE id=?').get(user.id);
  if (!me || me.suspended_at) throw new HttpError(401, 'Please log in');
  if (!me.terms_accepted_at) throw new HttpError(403, 'Please accept the terms of use first');
  if (isBlocked(c.trader_id, c.provider_id)) throw new HttpError(403, 'Messages with this user are blocked');
  const text = clean(str(body, { required: true, label: 'Message', max: 2000 }));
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
  // Cookies are only trusted from our own page; the phone apps send their token explicitly.
  const appToken = bearer(`Bearer ${socket.handshake.auth?.token || ''}`);
  const token = appToken || (APP_ORIGINS.includes(socket.handshake.headers.origin) ? null : parseCookies(socket.handshake.headers.cookie).sid);
  socket.user = userFromToken(token);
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
