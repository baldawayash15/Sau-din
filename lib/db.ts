import { DatabaseSync, type SQLInputValue, type StatementResultingChanges, type StatementSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import backups, { type Backups } from './backup.ts';

// The type given to get() and all() says what the query returns. SQLite does not check it, so keep it true to the SQL.
export interface Store {
  db: DatabaseSync;
  dir: string;
  get<T = unknown>(sql: string, ...p: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...p: SQLInputValue[]): T[];
  run(sql: string, ...p: SQLInputValue[]): StatementResultingChanges;
  tx<T>(fn: () => T): T;
  setting(k: string, fallback?: string): string;
  setSetting(k: string, v: string): void;
  seal(text: string): string;
  unseal(b64: string): string;
  fingerprint(text: string): string;
  backups: Backups;
}

// daily:   `total` is paid back in equal parts over `days`.
// monthly: `monthly` interest every month, then the whole `principal` at the end.
const LOANS = `CREATE TABLE IF NOT EXISTS loans (
  id INTEGER PRIMARY KEY,
  borrower_id INTEGER NOT NULL REFERENCES borrowers(id),
  given_by INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'daily' CHECK (kind IN ('daily','monthly')),
  total INTEGER NOT NULL,
  principal INTEGER NOT NULL,
  interest INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  days INTEGER NOT NULL,
  monthly INTEGER NOT NULL DEFAULT 0,
  office_cash INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','cancelled')),
  client_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  CHECK (principal + interest = total AND daily * days = CASE kind WHEN 'daily' THEN total ELSE 0 END),
  CHECK ((kind = 'monthly') = (monthly > 0))
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('lender','agent')),
  login_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  mobile TEXT,
  pass_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY,
  total INTEGER NOT NULL,
  principal INTEGER NOT NULL,
  days INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'daily',
  monthly INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS borrowers (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  dob TEXT NOT NULL,
  address TEXT NOT NULL,
  aadhaar_enc TEXT,
  aadhaar_hash TEXT UNIQUE,
  aadhaar_last4 TEXT NOT NULL,
  aadhaar_consent_at TEXT NOT NULL,
  pan TEXT UNIQUE,
  mobile TEXT NOT NULL,
  alt_mobile TEXT,
  created_at TEXT NOT NULL
);

${LOANS}

CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY,
  loan_id INTEGER NOT NULL REFERENCES loans(id),
  agent_id INTEGER NOT NULL REFERENCES users(id),
  client_id TEXT NOT NULL UNIQUE,
  date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  principal INTEGER NOT NULL DEFAULT 0,
  interest INTEGER NOT NULL DEFAULT 0,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  recorded_at TEXT NOT NULL,
  voided_at TEXT,
  void_reason TEXT,
  closes INTEGER NOT NULL DEFAULT 0,
  office_cash INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS collections_loan ON collections(loan_id, date, id);
CREATE INDEX IF NOT EXISTS collections_date ON collections(date, agent_id);
CREATE INDEX IF NOT EXISTS loans_borrower ON loans(borrower_id);
CREATE INDEX IF NOT EXISTS borrowers_agent ON borrowers(agent_id);

CREATE TABLE IF NOT EXISTS cash_moves (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('given','returned')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  note TEXT,
  created_at TEXT NOT NULL,
  collection_id INTEGER REFERENCES collections(id)
);
-- collection_id is only set on entries from older versions, which are turned into one entry per agent by handOverOldCollections().
CREATE UNIQUE INDEX IF NOT EXISTS cash_moves_collection ON cash_moves(collection_id);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('emi','rent','salary','other')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  note TEXT,
  client_id TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS expenses_date ON expenses(date);
`;

// Views hold no data, so they are rebuilt on every start and always match this version.
const VIEWS = `
-- Only entries that count: cancelled ones stay in the table but never reach a total.
CREATE VIEW live_collections AS
  SELECT * FROM collections WHERE voided_at IS NULL;

CREATE VIEW loan_view AS
  SELECT l.*, b.agent_id, b.name AS borrower, b.mobile, b.alt_mobile, b.address, u.name AS agent,
    COALESCE((SELECT SUM(amount) FROM live_collections c WHERE c.loan_id = l.id), 0) AS paid,
    COALESCE((SELECT SUM(principal) FROM live_collections c WHERE c.loan_id = l.id), 0) AS principal_back,
    COALESCE((SELECT SUM(interest) FROM live_collections c WHERE c.loan_id = l.id), 0) AS interest_got
  FROM loans l JOIN borrowers b ON b.id = l.borrower_id JOIN users u ON u.id = b.agent_id;
`;

// Keeps a full copy of the records in backups/ before an update changes them.
function copyBeforeUpdate(db: DatabaseSync, dir: string) {
  const folder = path.join(dir, 'backups');
  fs.mkdirSync(folder, { recursive: true });
  db.prepare('VACUUM INTO ?').run(path.join(folder, `before-update-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.db`));
}

// Brings records made by an older version of the app up to date. Runs once, all or nothing.
function upgrade(db: DatabaseSync, dir: string) {
  const has = (table: string, col: string) => db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col);
  if (!has('loans', 'id') || has('loans', 'kind')) return;
  copyBeforeUpdate(db, dir);
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
  try {
    const count = (t: string) => db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(principal), 0) s FROM ${t}`).get() as { n: number; s: number };
    const before = count('loans');
    const cols = 'id, borrower_id, given_by, total, principal, interest, daily, days, start_date, status, client_id, created_at';
    db.exec(`DROP VIEW IF EXISTS loan_view; DROP VIEW IF EXISTS live_collections;
      ${LOANS.replace('IF NOT EXISTS loans', 'loans_new')}
      INSERT INTO loans_new (${cols}) SELECT ${cols} FROM loans;
      DROP TABLE loans; ALTER TABLE loans_new RENAME TO loans;
      ALTER TABLE plans ADD COLUMN kind TEXT NOT NULL DEFAULT 'daily';
      ALTER TABLE plans ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE collections ADD COLUMN closes INTEGER NOT NULL DEFAULT 0;
      INSERT INTO plans (total, principal, days, kind, monthly) VALUES (10000000, 10000000, 0, 'monthly', 1000000);`);
    const after = count('loans');
    if (before.n !== after.n || before.s !== after.s || db.prepare('PRAGMA foreign_key_check').get())
      throw new Error('The records did not match after the update.');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw new Error(`The update could not be finished and your records were not changed. ${(e as Error).message}`);
  }
}

// Older versions counted everything an agent collected as handed to the office at once, with one cash entry per collection.
// Now only the lent amount is; the interest stays with the agent until the office receives it. This swaps the old entries
// for one entry per agent, so the cash each agent holds is the same before and after. Runs once, all or nothing.
function handOverOldCollections(db: DatabaseSync, dir: string) {
  if (!db.prepare('SELECT 1 FROM cash_moves WHERE collection_id IS NOT NULL LIMIT 1').get()) return;
  copyBeforeUpdate(db, dir);
  const sum = (sql: string, ...p: SQLInputValue[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  const moves = (kind: string, id: number) => sum('SELECT COALESCE(SUM(amount), 0) n FROM cash_moves WHERE kind = ? AND agent_id = ?', kind, id);
  const got = (col: string, id: number) => sum(`SELECT COALESCE(SUM(${col}), 0) n FROM live_collections WHERE office_cash = 0 AND agent_id = ?`, id);
  const lent = (id: number) => sum("SELECT COALESCE(SUM(principal), 0) n FROM loans WHERE office_cash = 0 AND status <> 'cancelled' AND given_by = ?", id);
  db.exec('BEGIN IMMEDIATE');
  try {
    const agents = db
      .prepare('SELECT agent_id id, SUM(amount) handed, MAX(date) last FROM cash_moves WHERE collection_id IS NOT NULL GROUP BY agent_id')
      .all() as { id: number; handed: number; last: string }[];
    const old = new Map(agents.map(a => [a.id, moves('given', a.id) + got('amount', a.id) - lent(a.id) - moves('returned', a.id)]));
    const add = db.prepare('INSERT INTO cash_moves (agent_id, date, kind, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const a of agents) {
      const change = a.handed - got('principal', a.id);
      if (change > 0) add.run(a.id, a.last, 'returned', change, 'Interest handed over before this update', new Date().toISOString());
      if (change < 0) add.run(a.id, a.last, 'given', -change, 'Lent amount collected before this update', new Date().toISOString());
    }
    db.exec('DELETE FROM cash_moves WHERE collection_id IS NOT NULL');
    for (const a of agents) {
      if (moves('given', a.id) + got('interest', a.id) - lent(a.id) - moves('returned', a.id) !== old.get(a.id))
        throw new Error('The cash with an agent did not match after the update.');
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw new Error(`The update could not be finished and your records were not changed. ${(e as Error).message}`);
  }
}

function open(dir: string): Store {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ledger.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;');
  upgrade(db, dir);
  // office_cash = 1 when the office itself paid out or received the cash, so it never passed through the agent.
  for (const t of ['loans', 'collections']) {
    const cols = db
      .prepare(`SELECT name FROM pragma_table_info('${t}')`)
      .all()
      .map(c => c.name);
    if (cols.length && !cols.includes('office_cash')) db.exec(`ALTER TABLE ${t} ADD COLUMN office_cash INTEGER NOT NULL DEFAULT 0`);
  }
  const moves = db
    .prepare("SELECT name FROM pragma_table_info('cash_moves')")
    .all()
    .map(c => c.name);
  if (moves.length && !moves.includes('collection_id')) db.exec('ALTER TABLE cash_moves ADD COLUMN collection_id INTEGER REFERENCES collections(id)');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  db.exec('DROP VIEW IF EXISTS loan_view; DROP VIEW IF EXISTS live_collections;' + VIEWS);
  handOverOldCollections(db, dir);

  // The key that locks Aadhaar numbers lives outside the database file.
  const keyFile = path.join(dir, 'aadhaar.key');
  if (!process.env.AADHAAR_KEY && !fs.existsSync(keyFile)) {
    if (db.prepare('SELECT 1 FROM borrowers WHERE aadhaar_enc IS NOT NULL LIMIT 1').get()) {
      throw new Error(`The file aadhaar.key is missing from ${dir}. Put back your saved copy, then start again.`);
    }
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const key = Buffer.from((process.env.AADHAAR_KEY || fs.readFileSync(keyFile, 'utf8')).trim(), 'hex');
  if (key.length !== 32) throw new Error('The Aadhaar key must be 64 hex characters.');
  const hashKey = crypto.createHmac('sha256', key).update('aadhaar-lookup').digest();

  const cache = new Map<string, StatementSync>();
  const q = (sql: string) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };

  const base: Omit<Store, 'backups'> = {
    db,
    dir,
    get: <T>(sql: string, ...p: SQLInputValue[]) => q(sql).get(...p) as T | undefined,
    all: <T>(sql: string, ...p: SQLInputValue[]) => q(sql).all(...p) as T[],
    run: (sql, ...p) => q(sql).run(...p),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    setting: (k, fallback = '') => base.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', k)?.value ?? fallback,
    setSetting: (k, v) => base.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v),

    seal(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    unseal(b64) {
      const raw = Buffer.from(b64, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      return d.update(raw.subarray(28), undefined, 'utf8') + d.final('utf8');
    },
    fingerprint: text => crypto.createHmac('sha256', hashKey).update(text).digest('hex'),
  };
  const store: Store = Object.assign(base, { backups: backups(base, key) });

  if (!store.get('SELECT 1 FROM plans')) {
    for (const t of [10000, 15000, 20000, 25000, 30000, 50000]) {
      store.run('INSERT INTO plans (total, principal, days) VALUES (?, ?, 100)', t * 100, t * 80);
    }
    store.run("INSERT INTO plans (total, principal, days, kind, monthly) VALUES (10000000, 10000000, 0, 'monthly', 1000000)");
  }
  return store;
}

export { open };
