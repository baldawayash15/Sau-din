// Sau Din: 100-day loan book. Started by server.js. Needs Node.js 22.20, 24.8 or newer, nothing else to install.
//   node server.js                start
//   node server.js --demo         start with made-up data
//   node server.js --open         also open the browser
//   node server.js --reset-lender set a new lender password
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { open, type Store } from './lib/db.ts';
import { hashPassword } from './lib/auth.ts';
import api from './lib/api.ts';
import seed from './lib/demo.ts';
import { turnstileKeys, type Turnstile } from './lib/turnstile.ts';
import type { UserRow } from './lib/types.ts';

interface PublicFile {
  type: string;
  data: Buffer;
  gzip: Buffer | null;
  etag: string;
  font: boolean;
}

const args = new Set(process.argv.slice(2));
const demo = args.has('--demo');
const PORT = Number(process.env.PORT) || (demo ? 8090 : 8080);
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const dataDir = process.env.DATA_DIR || path.join(import.meta.dirname, demo ? 'data-demo' : 'data');

const say = (...a: string[]) => console.log(...a);
const openBrowser = (url: string) => {
  if (!args.has('--open')) return;
  const [cmd, a]: [string, string[]] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
};

let store: Store;
let turnstile: Turnstile | null;
try {
  turnstile = turnstileKeys(process.env);
} catch (e) {
  say('\n  ' + (e as Error).message + '\n');
  process.exit(1);
}
try {
  store = open(dataDir);
} catch (e) {
  say('\n  Could not open the records.\n  ' + (e as Error).message + '\n');
  process.exit(1);
}

if (args.has('--reset-lender')) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  (async () => {
    const u = store.get<UserRow>("SELECT * FROM users WHERE role = 'lender'");
    if (!u) {
      say('No lender login exists yet. Start the app and do the setup first.');
      process.exit(1);
    }
    const pw = (await rl.question(`New password for lender "${u.login_id}" (8 or more characters): `)).trim();
    if (pw.length < 8) {
      say('Too short. Nothing was changed.');
      process.exit(1);
    }
    store.run('UPDATE users SET pass_hash = ? WHERE id = ?', await hashPassword(pw), u.id);
    store.run('DELETE FROM sessions WHERE user_id = ?', u.id);
    say('Done. Log in with the new password.');
    process.exit(0);
  })();
} else start();

async function start() {
  if (demo) await seed(store);
  const setupCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  const handle = api(store, { demo, setupCode, turnstile });
  const files = loadFiles(path.join(import.meta.dirname, 'public'));

  const cloudflare = turnstile ? ' https://challenges.cloudflare.com' : '';
  const HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'self'; script-src 'self'${cloudflare}; frame-src 'self'${cloudflare}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    const https = req.headers['x-forwarded-proto'] === 'https';
    if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');

    if (!url.pathname.startsWith('/api/')) return sendFile(req, res, files.get(url.pathname === '/' ? '/index.html' : url.pathname));

    res.setHeader('Cache-Control', 'no-store');
    const json = (status: number, data: object) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(data));
    };
    try {
      let body: Record<string, unknown> | null = null;
      if (req.method !== 'GET') {
        // Other websites cannot send this content type here, which blocks forged requests.
        if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return json(415, { error: 'Not accepted.' });
        body = await readBody(req);
      }
      const token = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      const out = await handle({
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body,
        token,
        source: sourceOf(req),
      });
      if (out.session) {
        res.setHeader('Set-Cookie', `sid=${out.session.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${out.session.maxAge}${https ? '; Secure' : ''}`);
        return json(200, { ok: true });
      }
      if (out.csv !== undefined) {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${out.name}"`,
        });
        return res.end(out.csv);
      }
      if (out.zip) {
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': out.zip.length,
          'Content-Disposition': `attachment; filename="${out.name}"`,
        });
        return res.end(out.zip);
      }
      json(200, out);
    } catch (x) {
      const e = x as Error & {
        status?: number;
        field?: string;
        borrower_id?: number;
      };
      if (e.status)
        return json(e.status, {
          error: e.message,
          field: e.field,
          borrower_id: e.borrower_id,
        });
      console.error(new Date().toISOString(), req.method, url.pathname, e);
      json(500, {
        error: 'Something went wrong on the server. Nothing was saved. Try again.',
      });
    }
  });

  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') {
      say(`\n  The app is already running. Opening http://localhost:${PORT}\n`);
      openBrowser(`http://localhost:${PORT}`);
      setTimeout(() => process.exit(0), 1500);
    } else {
      say('\n  Could not start: ' + e.message);
      process.exit(1);
    }
  });

  server.listen(PORT, () => {
    const first = !store.get("SELECT 1 FROM users WHERE role = 'lender'");
    say(`\n  ${store.setting('business', 'Sau Din')} is running${demo ? ' with made-up demo data' : ''}. Keep this window open.\n`);
    say(`  On this computer:      http://localhost:${PORT}`);
    for (const list of Object.values(os.networkInterfaces()))
      for (const n of list || []) if (n.family === 'IPv4' && !n.internal) say(`  Phones on your Wi-Fi:  http://${n.address}:${PORT}`);
    if (first) say(`\n  First time? Your setup code is  ${setupCode}`);
    say('');
    openBrowser(`http://localhost:${PORT}` + (first ? `/#/setup/${setupCode}` : ''));
  });

  store.backups.run();
  setInterval(() => store.backups.run(), 3600000).unref();
  for (const s of ['SIGINT', 'SIGTERM'])
    process.on(s, () => {
      server.close();
      store.db.close();
      process.exit(0);
    });
}

function sourceOf(req: IncomingMessage): string {
  const direct = req.socket.remoteAddress || '';
  const local = direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1';
  if (!local && !TRUST_PROXY) return direct;
  return (
    String(req.headers['cf-connecting-ip'] || '') ||
    String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .pop()!
      .trim() ||
    direct
  );
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    const fail = (m: string) => reject(Object.assign(new Error(m), { status: 400 }));
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 65536) {
        fail('Too much data sent.');
        req.destroy();
      } else parts.push(c);
    });
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
        b && typeof b === 'object' && !Array.isArray(b) ? resolve(b) : fail('Not accepted.');
      } catch {
        fail('Not accepted.');
      }
    });
    req.on('error', reject);
  });
}

function loadFiles(root: string): Map<string, PublicFile> {
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/manifest+json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
  };
  const map = new Map<string, PublicFile>();
  for (const f of fs.readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!f.isFile()) continue;
    const full = path.join(f.parentPath, f.name);
    let name = '/' + path.relative(root, full).split(path.sep).join('/'),
      data: Buffer = fs.readFileSync(full);
    // Browsers cannot read TypeScript, so app.ts is served as app.js with its types taken out.
    if (name.endsWith('.ts')) {
      name = name.slice(0, -3) + '.js';
      data = Buffer.from(stripTypeScriptTypes(data.toString('utf8')));
    }
    const ext = path.extname(name);
    map.set(name, {
      type: types[ext] || 'application/octet-stream',
      data,
      gzip: ['.html', '.css', '.js', '.json', '.svg'].includes(ext) ? zlib.gzipSync(data) : null,
      etag: '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"',
      font: ext === '.woff2',
    });
  }
  return map;
}

function sendFile(req: IncomingMessage, res: ServerResponse, f: PublicFile | undefined) {
  if (!f || !['GET', 'HEAD'].includes(req.method ?? '')) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Page not found');
    return;
  }
  res.setHeader('ETag', f.etag);
  res.setHeader('Cache-Control', f.font ? 'public, max-age=31536000' : 'no-cache');
  if (req.headers['if-none-match'] === f.etag) {
    res.writeHead(304);
    res.end();
    return;
  }
  const zip = f.gzip && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (zip) res.setHeader('Content-Encoding', 'gzip');
  res.writeHead(200, { 'Content-Type': f.type, Vary: 'Accept-Encoding' });
  res.end(req.method === 'HEAD' ? undefined : zip ? f.gzip : f.data);
}
