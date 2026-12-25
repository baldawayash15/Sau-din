'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const DAYS = 86400000;

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + (await scrypt(pw.normalize('NFKC'), salt, 32)).toString('hex');
}
async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const got = await scrypt(String(pw).normalize('NFKC'), Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}
// Compared against when the ID does not exist, so both cases take the same time.
const DUMMY = '00'.repeat(16) + ':' + '00'.repeat(32);

function sessions(store) {
  return {
    start(user) {
      const token = crypto.randomBytes(32).toString('base64url');
      const life = user.role === 'agent' ? 30 * DAYS : 1 * DAYS;
      store.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
      store.run('INSERT INTO sessions VALUES (?, ?, ?)', sha(token), user.id, Date.now() + life);
      return { token, maxAge: life / 1000 };
    },
    find(token) {
      if (!token) return null;
      return store.get(`SELECT u.id, u.role, u.name, u.login_id FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`, sha(token), Date.now()) || null;
    },
    end: token => token && store.run('DELETE FROM sessions WHERE token_hash = ?', sha(token)),
    endAll: userId => store.run('DELETE FROM sessions WHERE user_id = ?', userId),
  };
}

// Slows down password guessing: too many wrong tries and the key has to wait.
function limiter(max, waitMs) {
  const seen = new Map();
  return {
    wait(key) {
      const e = seen.get(key);
      if (!e) return 0;
      if (Date.now() > e.until) { seen.delete(key); return 0; }
      return e.n >= max ? Math.ceil((e.until - Date.now()) / 60000) : 0;
    },
    fail(key) {
      if (seen.size > 5000) for (const [k, e] of seen) if (Date.now() > e.until) seen.delete(k);
      const e = seen.get(key) || { n: 0 };
      e.n++; e.until = Date.now() + waitMs;
      seen.set(key, e);
    },
    clear: key => seen.delete(key),
  };
}

module.exports = { hashPassword, checkPassword, sessions, limiter, DUMMY };
