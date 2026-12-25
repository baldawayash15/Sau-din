// Backups. A daily copy of the records, a weekly zip every Sunday, and a zip on demand.
// Each zip holds a complete "data" folder, so putting one back is only a matter of copying that folder.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { today, addDays } from './money.ts';
import type { Store } from './db.ts';
import type { WeeklyBackup } from './types.ts';
const deflate = promisify(zlib.deflateRaw);

const KEEP_DAILY = 30,
  KEEP_WEEKLY = 12;
const WEEKLY = /^sau-din-weekly-(\d{4}-\d\d-\d\d)\.zip$/;

const HOW_TO = `HOW TO PUT THIS BACKUP BACK

This zip holds all records up to the date and time in its file name.
Anything entered after that is not in it.

On a Windows PC
  1. Close the black app window.
  2. In your "Sau Din" folder, rename the folder "data" to "data-old".
     Do not delete it until you are sure everything is right.
  3. Unzip this file. Copy the "data" folder from it into your "Sau Din" folder.
  4. Open Start.bat and log in. Use the password you had when this backup was made.
  5. Check your totals.

On a new PC
  Unzip "Sau Din loan app.zip" first, then do steps 3 to 5.

KEEP THIS FILE PRIVATE
  It holds every borrower's details. The file aadhaar.key inside it unlocks the
  Aadhaar numbers. Do not send it by WhatsApp or email. Keep it on a pen drive
  that stays locked away.
`.replace(/\n/g, '\r\n');

// A plain zip that Windows opens by itself.
async function zip(files: [name: string, data: Buffer][]) {
  const t = new Date(Date.now() + 19800000); // Indian time, shown as the date of each file
  const time = (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | (t.getUTCSeconds() >> 1);
  const date = ((t.getUTCFullYear() - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate();
  const body: Buffer[] = [],
    index: Buffer[] = [];
  let at = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name),
      packed = await deflate(data);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0);
    h.writeUInt16LE(0x800, 2);
    h.writeUInt16LE(8, 4);
    h.writeUInt16LE(time, 6);
    h.writeUInt16LE(date, 8);
    h.writeUInt32LE(zlib.crc32(data), 10);
    h.writeUInt32LE(packed.length, 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    body.push(Buffer.from('PK\x03\x04'), h, n, packed);
    index.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), h, tail, n);
    at += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(index),
    end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(dir.length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...body, dir, Buffer.from('PK\x05\x06'), end]);
}

export type Backups = ReturnType<typeof backups>;

export default function backups(store: Omit<Store, 'backups'>, key: Buffer) {
  const folder = path.join(store.dir, 'backups'),
    weekly = path.join(folder, 'weekly');
  let problem: string | null = null,
    running: Promise<void> | null = null;

  // Copies the records while the app keeps running, and proves the copy opens before trusting it.
  function copyTo(target: string) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const part = `${target}.${crypto.randomBytes(4).toString('hex')}.part`;
    try {
      store.db.prepare('VACUUM INTO ?').run(part);
      const copy = new DatabaseSync(part, { readOnly: true });
      const state = Object.values(copy.prepare('PRAGMA quick_check').get() ?? {})[0];
      copy.close();
      if (state !== 'ok') throw new Error('The copy did not pass its check: ' + state);
      fs.renameSync(part, target);
    } finally {
      fs.rmSync(part, { force: true });
    }
  }

  async function makeZip() {
    const temp = path.join(folder, `now-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      copyTo(temp);
      return await zip([
        ['HOW TO RESTORE.txt', Buffer.from(HOW_TO)],
        ['data/ledger.db', fs.readFileSync(temp)],
        ['data/aadhaar.key', Buffer.from(key.toString('hex'))],
      ]);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  const list = (): WeeklyBackup[] =>
    (fs.existsSync(weekly) ? fs.readdirSync(weekly) : [])
      .filter(f => WEEKLY.test(f))
      .sort()
      .reverse()
      .map(name => ({ name, date: WEEKLY.exec(name)![1], size: fs.statSync(path.join(weekly, name)).size }));

  function daily(day: string) {
    const target = path.join(folder, `ledger-${day}.db`);
    if (fs.existsSync(target)) return;
    copyTo(target);
    for (const f of fs
      .readdirSync(folder)
      .filter(f => /^ledger-.*\.db$/.test(f))
      .sort()
      .slice(0, -KEEP_DAILY))
      fs.unlinkSync(path.join(folder, f));
  }

  // Due once the latest Sunday has no zip. If the PC was off that day, it is made at the next chance.
  async function week(day: string) {
    if (!store.get('SELECT 1 FROM loans')) return;
    const sunday = addDays(day, -new Date(day + 'T00:00:00Z').getUTCDay());
    if (list().some(b => b.date >= sunday)) return;
    const target = path.join(weekly, `sau-din-weekly-${day}.zip`),
      part = target + '.part';
    const data = await makeZip();
    fs.mkdirSync(weekly, { recursive: true });
    fs.writeFileSync(part, data, { mode: 0o600 });
    fs.renameSync(part, target);
    for (const b of list().slice(KEEP_WEEKLY)) fs.unlinkSync(path.join(weekly, b.name));
  }

  return {
    list,
    makeZip,
    problem: () => problem,
    read(name: string) {
      return list().some(b => b.name === name) ? fs.readFileSync(path.join(weekly, name)) : null;
    },
    // Called at the start and every hour.
    run(day = today()) {
      running ??= (async () => {
        try {
          daily(day);
          await week(day);
          problem = null;
        } catch (x) {
          const e = x as NodeJS.ErrnoException;
          problem = e.code === 'ENOSPC' || /disk is full/i.test(e.message) ? 'The disk is full. Free some space on the office computer.' : e.message;
          console.error('Backup failed:', e.message);
        } finally {
          running = null;
        }
      })();
      return running;
    },
  };
}
