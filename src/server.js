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
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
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
SELECT c.*, u.company AS provider_company, u.name AS provider_name, pp.modes AS provider_modes,
  COALESCE(c.driver_name, u.name) AS contact_name, COALESCE(c.driver_phone, u.phone) AS contact_phone,
  COALESCE((SELECT SUM(b.cbm) FROM bookings b WHERE b.container_id = c.id AND b.status='confirmed'),0) AS booked_cbm,
  COALESCE((SELECT SUM(b.weight_kg) FROM bookings b WHERE b.container_id = c.id AND b.status='confirmed'),0) AS booked_kg,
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

// Driver contacts are for traders, admins and the provider who listed them, not for competing providers.
const seesContacts = (u) => u.role === 'trader' || u.role === 'admin';
function withoutContact(c) {
  const { driver_name, driver_phone, contact_name, contact_phone, ...rest } = c; // eslint-disable-line no-unused-vars
  return rest;
}
const containerFor = (u, c) => (seesContacts(u) || c.provider_id === u.id ? c : withoutContact(c));

function broadcastContainer(id) {
  const c = getContainer(id);
  if (!c) return;
  const owner = `user:${c.provider_id}`;
  const hidden = db.prepare('SELECT blocker_id AS id FROM blocks WHERE blocked_id=? UNION SELECT blocked_id FROM blocks WHERE blocker_id=?')
    .all(c.provider_id, c.provider_id).map((r) => `user:${r.id}`);
  io.to('market:contacts').to(owner).except(hidden).emit('container:update', c);
  io.to('market').except([owner, ...hidden]).emit('container:update', withoutContact(c));
}

// ---------- auth ----------
app.post('/api/auth/register-trader', authLimit, wrap(async (req, res) => {
  const b = req.body || {};
  mustAcceptTerms(b);
  const e = email(b.email); emailFree(e);
  const traderType = ['exporter', 'importer', 'both'].includes(b.trader_type) ? b.trader_type : 'exporter';
  const r = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,trader_type,terms_accepted_at) VALUES ('trader',?,?,?,?,?,?,datetime('now'))`)
    .run(clean(str(b.name, { required: true, label: 'Name', max: 120 })), e, str(b.phone, { max: 20 }),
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
  const affected = db.prepare(`SELECT b.id, b.trader_id, b.container_id, c.provider_id, c.code FROM bookings b JOIN containers c ON c.id=b.container_id
    WHERE b.status='confirmed' AND (b.trader_id=? OR c.provider_id=?)`).all(user.id, user.id);
  const listings = db.prepare('SELECT id FROM containers WHERE provider_id=?').all(user.id);
  db.prepare('DELETE FROM users WHERE id=?').run(user.id); // everything else follows through ON DELETE CASCADE
  disconnectUser(user.id);
  listings.forEach((l) => io.to('market').to('market:contacts').emit('container:removed', { id: l.id }));
  for (const b of affected) {
    const other = b.trader_id === user.id ? b.provider_id : b.trader_id;
    io.to(`user:${other}`).emit('booking:cancelled', { bookingId: b.id, code: b.code });
    broadcastContainer(b.container_id);
  }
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
  if (suspend) { disconnectUser(u.id); listings.forEach((l) => broadcastContainer(l.id)); }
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
    db.prepare(`UPDATE containers SET status='closed' WHERE provider_id=? AND status='open'`).run(p.user_id);
  }
  notifyProvider(p.user_id);
  res.json({ ok: true });
}));

// ---------- marketplace ----------
app.get('/api/containers', requireMarket, (req, res) => {
  const where = ["c.status = 'open'", "c.departure_date >= date('now')", "pp.status = 'approved'",
    'NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id=? AND k.blocked_id=c.provider_id) OR (k.blocker_id=c.provider_id AND k.blocked_id=?))'];
  const params = [req.user.id, req.user.id];
  if (MODES.includes(req.query.mode)) { where.push('c.mode = ?'); params.push(req.query.mode); }
  if (req.query.origin) { where.push('c.origin LIKE ?'); params.push(`%${String(req.query.origin).slice(0, 80)}%`); }
  if (req.query.destination) { where.push('c.destination LIKE ?'); params.push(`%${String(req.query.destination).slice(0, 80)}%`); }
  let rows = db.prepare(`${CONTAINER_SQL} WHERE ${where.join(' AND ')} ORDER BY c.departure_date`).all(...params).map(shapeContainer);
  const minCbm = Number(req.query.min_cbm);
  if (minCbm > 0) rows = rows.filter((c) => c.available_cbm >= minCbm);
  res.json({ containers: rows.map((c) => containerFor(req.user, c)) });
});

app.get('/api/containers/:id', requireMarket, (req, res) => {
  const c = getContainer(Number(req.params.id));
  if (!c) throw new HttpError(404, 'Container not found');
  res.json({ container: containerFor(req.user, c) });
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
    driver_name: str(b.driver_name, { required: true, label: 'Driver / contact name', max: 120 }),
    driver_phone: phone(b.driver_phone, 'Driver / contact phone'),
    cargo_details: str(b.cargo_details, { max: 500 }) || null,
    notes: str(b.notes, { max: 500 }) || null,
  };
  [f.code, f.container_type, f.origin, f.destination, f.driver_name, f.cargo_details, f.notes].forEach(clean);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.departure_date)) throw new HttpError(400, 'Departure date must be YYYY-MM-DD');
  if (f.provider_used_cbm > f.capacity_cbm) throw new HttpError(400, 'Filled space cannot exceed capacity');
  return f;
}

app.get('/api/provider/containers', requireApprovedProvider, (req, res) => {
  res.json({ containers: db.prepare(`${CONTAINER_SQL} WHERE c.provider_id = ? ORDER BY c.departure_date DESC`).all(req.user.id).map(shapeContainer) });
});

app.post('/api/provider/containers', requireApprovedProvider, requireTerms, wrap(async (req, res) => {
  const f = containerFields(req.body || {});
  const r = db.prepare(`INSERT INTO containers (provider_id,code,mode,container_type,origin,destination,departure_date,arrival_date,capacity_cbm,capacity_kg,provider_used_cbm,provider_used_kg,price_per_cbm,notes,driver_name,driver_phone,cargo_details)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, f.code, f.mode, f.container_type, f.origin, f.destination, f.departure_date,
    f.arrival_date, f.capacity_cbm, f.capacity_kg, f.provider_used_cbm, f.provider_used_kg, f.price_per_cbm, f.notes,
    f.driver_name, f.driver_phone, f.cargo_details);
  const id = Number(r.lastInsertRowid);
  broadcastContainer(id);
  res.json({ container: getContainer(id) });
}));

app.patch('/api/provider/containers/:id', requireApprovedProvider, requireTerms, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const cur = getContainer(id);
  if (!cur || cur.provider_id !== req.user.id) throw new HttpError(404, 'Container not found');
  const b = req.body || {};
  const merged = containerFields({ ...cur, ...b });
  const status = ['open', 'closed', 'departed'].includes(b.status) ? b.status : cur.status;
  if (merged.provider_used_cbm + cur.booked_cbm > merged.capacity_cbm + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_cbm} CBM; capacity cannot drop below that`);
  if (merged.provider_used_kg + cur.booked_kg > merged.capacity_kg + 1e-9) throw new HttpError(409, `Traders have already booked ${cur.booked_kg} kg; capacity cannot drop below that`);
  db.prepare(`UPDATE containers SET code=?,mode=?,container_type=?,origin=?,destination=?,departure_date=?,arrival_date=?,capacity_cbm=?,capacity_kg=?,
    provider_used_cbm=?,provider_used_kg=?,price_per_cbm=?,notes=?,driver_name=?,driver_phone=?,cargo_details=?,status=?,updated_at=datetime('now') WHERE id=?`)
    .run(merged.code, merged.mode, merged.container_type, merged.origin, merged.destination, merged.departure_date, merged.arrival_date,
      merged.capacity_cbm, merged.capacity_kg, merged.provider_used_cbm, merged.provider_used_kg, merged.price_per_cbm, merged.notes,
      merged.driver_name, merged.driver_phone, merged.cargo_details, status, id);
  broadcastContainer(id);
  res.json({ container: getContainer(id) });
}));

app.get('/api/provider/bookings', requireApprovedProvider, (req, res) => {
  res.json({ bookings: db.prepare(`SELECT b.*, c.code, c.origin, c.destination, c.departure_date, u.name AS trader_name, u.company AS trader_company, COALESCE(b.contact_phone, u.phone) AS trader_phone, u.id AS trader_user_id
    FROM bookings b JOIN containers c ON c.id = b.container_id JOIN users u ON u.id = b.trader_id
    WHERE c.provider_id = ? AND b.status = 'confirmed' ORDER BY b.created_at DESC`).all(req.user.id) });
});

// ---------- bookings (no online payment: trader and provider settle directly) ----------
app.post('/api/bookings', requireRole('trader'), requireTerms, wrap(async (req, res) => {
  const b = req.body || {};
  const containerId = Number(b.container_id);
  const cbm = num(b.cbm, { min: 0.1, max: 10000, label: 'Space (CBM)' });
  const kg = num(b.weight_kg, { min: 1, max: 1e6, label: 'Weight (kg)' });
  const desc = clean(str(b.cargo_description, { required: true, label: 'Cargo description', max: 500 }));

  const contactPhone = phone(b.contact_phone || req.user.phone, 'Your phone number');

  const booking = tx(() => {
    const c = getContainer(containerId);
    if (!c || c.status !== 'open' || isBlocked(req.user.id, c.provider_id)) throw new HttpError(404, 'This container is not open for booking');
    if (c.departure_date < new Date().toISOString().slice(0, 10)) throw new HttpError(409, 'This container has already departed');
    if (cbm > c.available_cbm) throw new HttpError(409, `Only ${c.available_cbm} CBM is available now`);
    if (kg > c.available_kg) throw new HttpError(409, `Only ${c.available_kg} kg of weight capacity is available now`);
    const amountPaise = Math.round(cbm * c.price_per_cbm * 100);
    const r = db.prepare(`INSERT INTO bookings (container_id,trader_id,cbm,weight_kg,cargo_description,contact_phone,amount_paise,status)
      VALUES (?,?,?,?,?,?,?,'confirmed')`).run(containerId, req.user.id, cbm, kg, desc, contactPhone, amountPaise);
    return db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(r.lastInsertRowid));
  });
  broadcastContainer(containerId);
  const c = getContainer(containerId);
  io.to(`user:${c.provider_id}`).emit('booking:new', { bookingId: booking.id });
  res.json({ booking, contact: { name: c.contact_name, phone: c.contact_phone, company: c.provider_company } });
}));

// Either side can cancel a reservation, which frees the space again.
app.post('/api/bookings/:id/cancel', requireRole('trader', 'provider'), wrap(async (req, res) => {
  const b = db.prepare(`SELECT b.*, c.provider_id, c.code FROM bookings b JOIN containers c ON c.id = b.container_id WHERE b.id = ?`).get(Number(req.params.id));
  if (!b || ![b.trader_id, b.provider_id].includes(req.user.id)) throw new HttpError(404, 'Booking not found');
  if (b.status !== 'confirmed') throw new HttpError(409, 'This booking is already cancelled');
  db.prepare(`UPDATE bookings SET status='cancelled' WHERE id=?`).run(b.id);
  broadcastContainer(b.container_id);
  const other = req.user.id === b.trader_id ? b.provider_id : b.trader_id;
  io.to(`user:${other}`).emit('booking:cancelled', { bookingId: b.id, code: b.code });
  res.json({ ok: true });
}));

app.get('/api/bookings', requireRole('trader'), (req, res) => {
  res.json({ bookings: db.prepare(`SELECT b.*, c.code, c.mode, c.container_type, c.origin, c.destination, c.departure_date, c.provider_id, c.cargo_details, u.company AS provider_company,
      COALESCE(c.driver_name, u.name) AS contact_name, COALESCE(c.driver_phone, u.phone) AS provider_phone
    FROM bookings b JOIN containers c ON c.id = b.container_id JOIN users u ON u.id = c.provider_id
    WHERE b.trader_id = ? ORDER BY b.created_at DESC`).all(req.user.id) });
});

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

// Traders start chats with providers; approved providers can start chats with traders who booked them.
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
    if (!db.prepare(`SELECT 1 FROM users WHERE id=? AND role='trader'`).get(traderId)) throw new HttpError(404, 'Trader not found');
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
  if (canSeeMarket(u)) socket.join(seesContacts(u) ? 'market:contacts' : 'market');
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
