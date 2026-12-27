// SQLite storage using Node's built-in node:sqlite (Node 22.13+). No native build step needed.
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'cargo.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL CHECK (role IN ('trader','provider','admin')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  password_hash TEXT NOT NULL,
  company TEXT,
  trader_type TEXT,               -- exporter | importer | both (traders only)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A logistics provider's registration application. One per provider user.
CREATE TABLE IF NOT EXISTS provider_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  legal_name TEXT NOT NULL,
  gstin TEXT,
  pan TEXT,
  modes TEXT NOT NULL,            -- comma list: rail,road,ship,air
  address TEXT,
  city TEXT,
  state TEXT,
  pincode TEXT,
  fleet_details TEXT,
  years_in_operation INTEGER,
  licence_no TEXT,                -- e.g. IATA/CHA/MTO licence
  website TEXT,
  status TEXT NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted','inspection_scheduled','approved','rejected','changes_requested')),
  quality_score INTEGER NOT NULL DEFAULT 0,
  quality_report TEXT,            -- JSON list of checks
  inspection_date TEXT,
  inspector TEXT,
  inspection_notes TEXT,
  inspection_passed INTEGER,      -- null until inspected, then 0/1
  decision_note TEXT,
  decided_at TEXT,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A container / wagon / truck / ULD with spare space on a specific trip.
CREATE TABLE IF NOT EXISTS containers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL,             -- e.g. MSKU1234567
  mode TEXT NOT NULL CHECK (mode IN ('rail','road','ship','air')),
  container_type TEXT NOT NULL,   -- 20ft, 40ft, 40ft HC, ULD, 32ft truck...
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  departure_date TEXT NOT NULL,
  arrival_date TEXT,
  capacity_cbm REAL NOT NULL,
  capacity_kg REAL NOT NULL,
  provider_used_cbm REAL NOT NULL DEFAULT 0,  -- space already filled by the provider's own/offline cargo
  provider_used_kg REAL NOT NULL DEFAULT 0,
  price_per_cbm REAL NOT NULL,    -- INR
  driver_name TEXT,               -- driver or contact person for this trip
  driver_phone TEXT,
  cargo_details TEXT,             -- what is on board / what can be added
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','departed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  trader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cbm REAL NOT NULL,
  weight_kg REAL NOT NULL,
  cargo_description TEXT NOT NULL,
  contact_phone TEXT,             -- number the provider should call about this cargo
  amount_paise INTEGER NOT NULL,  -- estimate only; trader and provider settle directly
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  container_id INTEGER REFERENCES containers(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_message_at TEXT,
  UNIQUE (trader_id, provider_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);

-- One user stopping contact from another.
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reported_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  container_id INTEGER REFERENCES containers(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Upgrade databases created by v1, which had online payment and no driver details.
function addColumn(table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}
['driver_name', 'driver_phone', 'cargo_details'].forEach((c) => addColumn('containers', c));
addColumn('bookings', 'contact_phone');
['terms_accepted_at', 'suspended_at'].forEach((c) => addColumn('users', c));
db.exec("UPDATE bookings SET status='cancelled' WHERE status IN ('pending_payment','expired')");

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Seed an admin account (and optional demo data) on first run.
function seed() {
  const production = process.env.NODE_ENV === 'production';
  if (production && (process.env.ADMIN_PASSWORD || 'admin123') === 'admin123') {
    throw new Error('Set ADMIN_PASSWORD to a private value before running in production');
  }
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@cargospace.local').trim().toLowerCase();
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
  if (!exists) {
    db.prepare(`INSERT INTO users (role,name,email,password_hash,terms_accepted_at) VALUES ('admin','Platform Admin',?,?,datetime('now'))`)
      .run(adminEmail, bcrypt.hashSync(process.env.ADMIN_PASSWORD || 'admin123', 10));
    console.log(`Seeded admin: ${adminEmail}`);
  }
  // Demo accounts have public passwords, so a live server only gets them when asked.
  if (process.env.SEED_DEMO === '0' || (production && process.env.SEED_DEMO !== '1')) return;
  if (db.prepare("SELECT id FROM users WHERE email='provider@demo.in'").get()) return;
  const pw = bcrypt.hashSync('demo123', 10);
  const p = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,terms_accepted_at) VALUES ('provider','Ravi Kumar','provider@demo.in','9876543210',?,'Coastal Freight Lines',datetime('now'))`).run(pw);
  const pid = Number(p.lastInsertRowid);
  db.prepare(`INSERT INTO provider_profiles (user_id,legal_name,gstin,pan,modes,address,city,state,pincode,fleet_details,years_in_operation,licence_no,status,quality_score,inspection_date,inspector,inspection_notes,inspection_passed,decision_note,decided_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'approved',92,date('now','-3 day'),'Demo Inspector','Yard and fleet verified.',1,'Approved after inspection',datetime('now','-2 day'))`)
    .run(pid, 'Coastal Freight Lines Pvt Ltd', '33ABCDE1234F1Z5', 'ABCDE1234F', 'road,ship', '12 Harbour Road', 'Chennai', 'Tamil Nadu', '600001', '12 trucks (32ft), NVOCC with 40 TEU/month', 8, 'MTO/DGS/1234/2018');
  const add = db.prepare(`INSERT INTO containers (provider_id,code,mode,container_type,origin,destination,departure_date,arrival_date,capacity_cbm,capacity_kg,provider_used_cbm,provider_used_kg,price_per_cbm,notes,driver_name,driver_phone,cargo_details)
    VALUES (?,?,?,?,?,?,date('now',?),date('now',?),?,?,?,?,?,?,?,?,?)`);
  add.run(pid, 'CFLU4021337', 'ship', '40ft HC', 'Chennai Port', 'Jebel Ali, Dubai', '+5 day', '+16 day', 76, 26500, 41, 14000, 4200, 'LCL, general cargo only', 'Joseph Mathew', '9876501234', 'Garments and leather goods on board. No liquids or hazardous cargo.');
  add.run(pid, 'CFLU2009981', 'ship', '20ft', 'Chennai Port', 'Port Klang, Malaysia', '+8 day', '+15 day', 33, 21700, 20, 9000, 3800, null, 'Joseph Mathew', '9876501234', 'Machine parts on board. Palletised cargo preferred.');
  add.run(pid, 'TN09-AX-4521', 'road', '32ft MXL truck', 'Tiruppur', 'JNPT, Mumbai', '+2 day', '+5 day', 60, 9000, 25, 4000, 1100, 'Textiles preferred', 'Murugan S', '9876505678', 'Knitwear cartons on board. Dry cartons only.');
  const t = db.prepare(`INSERT INTO users (role,name,email,phone,password_hash,company,trader_type,terms_accepted_at) VALUES ('trader','Anita Shah','trader@demo.in','9123456780',?,'Shah Handicrafts','exporter',datetime('now'))`).run(pw);
  console.log('Seeded demo provider (provider@demo.in / demo123) and trader (trader@demo.in / demo123)');
  return { pid, tid: Number(t.lastInsertRowid) };
}

module.exports = { db, tx, seed };
