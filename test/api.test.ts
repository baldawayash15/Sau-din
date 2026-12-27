// Run with: node --test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as M from '../lib/money.ts';
import { verhoeffOk } from '../lib/check.ts';
import { open } from '../lib/db.ts';
import api from '../lib/api.ts';
import { turnstileKeys } from '../lib/turnstile.ts';
import type { AgentTotals, CashMove, Entry, Expense, LoanView, Plan, SummaryAgent } from '../lib/types.ts';

const PORT = 18321,
  URL_ = `http://localhost:${PORT}/api`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saudin-'));
// Answers are left loosely typed here on purpose: the tests check what the server really sends.
type Answer = { status: number; body: any };
let proc: ChildProcessWithoutNullStreams,
  code: string,
  n = 0;
const T = M.today(),
  day = (k: number) => M.addDays(T, k);
const FLOAT = 100000000; // 10 lakh given to each agent at the start, so they have cash to lend
const cid = () => 'test-client-id-' + String(++n).padStart(6, '0');

function aadhaar(seed: number): string {
  const base = String(23456789000 + seed);
  for (let d = 0; d < 10; d++) if (verhoeffOk(base + d)) return base + d;
  throw new Error('No check digit fits.');
}
function client() {
  let cookie = '';
  return async (method: string, p: string, body?: object | null, headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<Answer> => {
    const r = await fetch(URL_ + p, { method, headers: { ...headers, cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const c = r.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0]!;
    const text = await r.text();
    return { status: r.status, body: /json/.test(r.headers.get('content-type') ?? '') ? JSON.parse(text) : text };
  };
}
type Client = ReturnType<typeof client>;
const lender = client(),
  ravi = client(),
  meena = client(),
  stranger = client();
const person = (k: number, o: object = {}) => ({
  name: 'Borrower ' + k,
  dob: '1985-04-12',
  address: 'Stall 4, Mandai Market',
  aadhaar: aadhaar(k),
  pan: '',
  mobile: '9876500' + String(100 + k),
  alt_mobile: '',
  consent: true,
  ...o,
});
const ok = (r: Answer) => {
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const refuse = (r: Answer, status: number, re?: RegExp) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (re) assert.match(r.body.error, re);
};
let raviId: number, meenaId: number, plan: Plan;

before(async () => {
  proc = spawn(process.execPath, ['server.js'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, PORT: String(PORT), DATA_DIR: dir } });
  code = await new Promise((res, rej) => {
    let out = '';
    proc.stdout.on('data', d => {
      out += d;
      const m = /setup code is\s+(\w+)/.exec(out);
      if (m) res(m[1]);
    });
    proc.on('exit', () => rej(new Error(out)));
  });
});
after(() => {
  proc.kill();
});

test('setup needs the code and works once', async () => {
  const d = { business: 'Test Finance', name: 'Owner', login_id: 'owner', password: 'owner-pass-1' };
  refuse(await lender('POST', '/setup', { ...d, code: 'WRONG' }), 400, /setup code/);
  ok(await lender('POST', '/setup', { ...d, code }));
  refuse(await stranger('POST', '/setup', { ...d, code }), 409);
});

test('agents are added and can log in', async () => {
  raviId = ok(await lender('POST', '/agents', { name: 'Ravi', login_id: 'Ravi', mobile: '9876543210', password: 'ravi-pass-1' })).id;
  meenaId = ok(await lender('POST', '/agents', { name: 'Meena', login_id: 'meena', mobile: '+91 98765 43211', password: 'meena-pass-1' })).id;
  refuse(await lender('POST', '/agents', { name: 'X Y', login_id: 'ravi', mobile: '9876543210', password: 'ravi-pass-1' }), 400, /taken/);
  ok(await ravi('POST', '/login', { login_id: 'ravi', password: 'ravi-pass-1' }));
  ok(await meena('POST', '/login', { login_id: 'meena', password: 'meena-pass-1' }));
  plan = ok(await ravi('GET', '/plans')).plans.find((p: Plan) => p.total === 1000000);
  assert.equal(plan.principal, 800000);
  // An agent can lend only cash they hold, so a loan with no cash is refused.
  refuse(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(90) }), 400, /only ₹0 cash/);
  for (const id of [raviId, meenaId]) ok(await lender('POST', `/agents/${id}/cash`, { kind: 'given', amount: FLOAT, date: T }));
});

test('strangers and agents cannot reach office pages', async () => {
  refuse(await stranger('GET', '/summary'), 401);
  for (const p of ['/summary', '/agents', '/report', '/report.csv', '/settings', '/agents/' + meenaId]) refuse(await ravi('GET', p), 403);
  refuse(await ravi('POST', '/plans', { total: 100000, principal: 1000, days: 100 }), 403);
  const r = await lender('POST', '/plans', {}, { 'content-type': 'text/plain' });
  assert.equal(r.status, 415);
});

test('the example loan: 8,000 given, 100 a day, 100 days, splits 80 and 20', async () => {
  const id = ok(
    await lender('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: day(-100), agent_id: raviId, borrower: person(1, { pan: 'abcde1234f' }) }),
  ).borrower_id;
  let l = ok(await ravi('GET', '/borrowers/' + id)).loans[0];
  assert.deepEqual([l.daily, l.balance, l.behind, l.due_today], [10000, 1000000, 990000, 10000]);
  for (let d = 1; d <= 100; d++) ok(await lender('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 10000, date: day(d - 100) }));
  l = ok(await ravi('GET', '/borrowers/' + id)).loans[0];
  assert.equal(l.entries.length, 100);
  assert.ok(l.entries.every((e: Entry) => e.principal === 8000 && e.interest === 2000));
  assert.deepEqual([l.status, l.paid, l.principal_back, l.interest_got, l.balance], ['closed', 1000000, 800000, 200000, 0]);
  refuse(await lender('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 10000, date: T }), 400, /fully paid/);
  const rep = ok(await lender('GET', `/report?from=${day(-100)}&to=${T}`));
  assert.deepEqual(rep.total, { principal: 800000, interest: 200000, amount: 1000000 });
  assert.equal(rep.rows[0].grand, 1000000);
  // cancelling an entry reopens the loan and every total follows
  const last = l.entries.at(-1);
  refuse(await ravi('POST', `/collections/${last.id}/void`, { reason: 'wrong' }), 403);
  ok(await lender('POST', `/collections/${last.id}/void`, { reason: 'Entered twice' }));
  refuse(await lender('POST', `/collections/${last.id}/void`, { reason: 'Entered twice' }), 404);
  l = ok(await ravi('GET', '/borrowers/' + id)).loans[0];
  assert.deepEqual([l.status, l.paid, l.due_today], ['active', 990000, 10000]);
});

test('odd amounts still add up to the exact loan', () => {
  let x = 7;
  const rnd = (k: number) => (x = (x * 1103515245 + 12345) % 2147483648) % k;
  for (let i = 0; i < 300; i++) {
    const days = 1 + rnd(200),
      daily = (1 + rnd(700)) * 100,
      total = days * daily,
      principal = 100 * (1 + rnd(total / 100));
    let paid = 0,
      p = 0,
      int = 0;
    while (paid < total) {
      const a = Math.min(total - paid, 100 * (1 + rnd(daily / 50)));
      const s = M.split({ total, principal }, paid, a);
      assert.ok(s.principal >= 0 && s.interest >= 0 && s.principal + s.interest === a);
      paid += a;
      p += s.principal;
      int += s.interest;
    }
    assert.deepEqual([p, int], [principal, total - principal]);
  }
});

test('agents see only their own borrowers', async () => {
  const id = ok(await meena('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: day(-3), borrower: person(2) })).borrower_id;
  const l = ok(await meena('GET', '/borrowers/' + id)).loans[0];
  refuse(await ravi('GET', '/borrowers/' + id), 404);
  refuse(await ravi('PUT', '/borrowers/' + id, person(2)), 404);
  refuse(await ravi('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 10000, date: T }), 404);
  refuse(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower_id: id }), 404);
  assert.equal(ok(await ravi('GET', '/borrowers')).borrowers.length, 1);
  assert.equal(ok(await ravi('GET', '/borrowers?agent=' + meenaId)).borrowers.length, 1);
  refuse(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(2, { name: 'Copy' }) }), 409, /another agent/);
  refuse(
    await ravi('POST', '/loans', { client_id: cid(), total: 100000, principal: 200000, days: 100, start_date: T, borrower: person(9) }),
    400,
    /cannot be more than/,
  );
});

test('an entry sent twice counts once, and wrong entries are refused', async () => {
  const l = ok(await meena('GET', '/today')).loans[0],
    one = { client_id: cid(), loan_id: l.id, amount: 10000, date: T };
  ok(await meena('POST', '/collections', one));
  assert.equal(ok(await meena('POST', '/collections', one)).repeat, true);
  assert.equal(ok(await meena('GET', '/today')).loans[0].paid_today, 10000);
  const e = (o: object, re: RegExp) => meena('POST', '/collections', { ...one, client_id: cid(), ...o }).then(r => refuse(r, 400, re));
  await e({ amount: 0 }, /whole number/);
  await e({ amount: -10000 }, /whole number/);
  await e({ amount: 10050 }, /whole number/);
  await e({ amount: '10000' }, /whole number/);
  await e({ amount: 99999900 }, /left to pay/);
  await e({ date: day(1) }, /future/);
  await e({ date: day(-3) }, /day after/);
  await e({ date: '2026-02-31' }, /date/);
});

test('loan sent twice is saved once', async () => {
  const b = { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(3) };
  const x = ok(await ravi('POST', '/loans', b)).borrower_id;
  assert.equal(ok(await ravi('POST', '/loans', b)).borrower_id, x);
  assert.equal(ok(await ravi('GET', '/borrowers/' + x)).loans.length, 1);
});

test('borrower details are checked', async () => {
  const t = (o: object, field: string, status = 400) =>
    ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(4, o) }).then(r => {
      refuse(r, status);
      assert.equal(r.body.field, field);
    });
  const good = aadhaar(4);
  await t({ aadhaar: good.slice(0, 11) + ((+good[11] + 1) % 10) }, 'aadhaar');
  await t({ aadhaar: '123' }, 'aadhaar');
  await t({ pan: 'ABC123' }, 'pan');
  await t({ pan: 'ABCDE1234F' }, 'pan', 409);
  await t({ mobile: '12345' }, 'mobile');
  await t({ alt_mobile: '9876500104' }, 'alt_mobile');
  await t({ dob: day(-365 * 10) }, 'dob');
  await t({ name: '' }, 'name');
  await t({ consent: false }, 'consent');
});

test('Aadhaar is locked in the file, masked on screen, and only the lender can open it', async () => {
  const full = aadhaar(2),
    list = ok(await lender('GET', '/borrowers?q=Borrower 2')).borrowers;
  const r = await lender('GET', '/borrowers/' + list[0].id);
  assert.ok(!JSON.stringify(r.body).includes(full) && !('aadhaar_enc' in r.body.borrower));
  refuse(await meena('POST', `/borrowers/${list[0].id}/aadhaar`), 403);
  assert.equal(ok(await lender('POST', `/borrowers/${list[0].id}/aadhaar`)).aadhaar, full);
  assert.match(ok(await lender('GET', '/settings')).activity[0].action, /full Aadhaar/);
  for (const f of fs.readdirSync(dir).filter(f => f.startsWith('ledger.db'))) assert.ok(!fs.readFileSync(path.join(dir, f)).includes(full), f);
});

test('cash with the agent adds up', async () => {
  ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'given', amount: 2000000, date: day(-4) }));
  ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: 5000, date: T }));
  ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: 500000, date: T }));
  const held = ok(await lender('GET', '/agents/' + meenaId)).agent.cash;
  refuse(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: held + 100, date: T }), 400, /cannot receive more/);
  const { agent } = ok(await lender('GET', '/agents/' + meenaId));
  // of what Meena collected, the lent amount went straight to the office and the interest stays with her
  assert.equal(agent.cash, FLOAT + 2000000 - 800000 - 500000 - 5000 + agent.interest_by_agent);
  assert.equal(ok(await meena('GET', '/my-record')).book.cash, agent.cash);
});

test('office summary agrees with the report', async () => {
  const s = ok(await lender('GET', '/summary')),
    r = ok(await lender('GET', '/report'));
  assert.equal(s.collected_today.amount, r.total.amount);
  assert.equal(
    s.agents.reduce((k: number, a: SummaryAgent) => k + a.collected_today, 0),
    r.total.amount,
  );
  assert.equal(s.lent, 800000 * 3);
  assert.equal(s.out, 800000 * 3 - 792000 - 8000);
});

test('Excel file has every column, masks Aadhaar and cannot carry a formula', async () => {
  const id = ok(
    await lender('POST', '/loans', {
      client_id: cid(),
      plan_id: plan.id,
      start_date: day(-2),
      agent_id: raviId,
      borrower: person(5, { name: '=HYPERLINK("x")' }),
    }),
  ).borrower_id;
  const l = ok(await lender('GET', '/borrowers/' + id)).loans[0];
  ok(await lender('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 25000, date: T }));
  const csv = (await lender('GET', '/report.csv')).body;
  assert.match(csv, /Lent amount received,Interest collected,Total collected,Grand total/);
  assert.match(csv, /"'=HYPERLINK/);
  assert.match(csv, /,200,50,250,250,9750/);
  assert.ok(!csv.includes(aadhaar(5)));
});

test('a borrower can move to another agent with their loan', async () => {
  const b = ok(await lender('GET', '/borrowers?q=Borrower 3')).borrowers[0];
  ok(await lender('PUT', '/borrowers/' + b.id, { ...person(3), aadhaar: '', agent_id: meenaId }));
  refuse(await ravi('GET', '/borrowers/' + b.id), 404);
  assert.equal(ok(await meena('GET', '/borrowers/' + b.id)).loans.length, 1);
});

test('loans can be cancelled only before any collection', async () => {
  const b = ok(await lender('GET', '/borrowers?q=Borrower 3')).borrowers[0];
  const l = ok(await lender('GET', '/borrowers/' + b.id)).loans[0];
  refuse(await meena('POST', `/loans/${l.id}/cancel`), 403);
  ok(await lender('POST', `/loans/${l.id}/cancel`));
  refuse(await meena('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 10000, date: T }), 400, /cancelled/);
  const with_ = ok(await lender('GET', '/borrowers?q=Borrower 2')).borrowers[0];
  refuse(await lender('POST', `/loans/${ok(await lender('GET', '/borrowers/' + with_.id)).loans[0].id}/cancel`), 400, /already has/);
});

test('month arithmetic, including short months', () => {
  assert.equal(M.addMonths('2026-12-16', 1), '2027-01-16');
  assert.equal(M.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(M.addMonths('2026-01-31', 2), '2026-03-31');
  assert.equal(M.addMonths('2027-12-31', 2), '2028-02-29');
  const l = { kind: 'monthly', status: 'active', start_date: '2026-01-10', principal: 10000000, monthly: 1000000, interest_got: 0 };
  const close = (day: string, got: number) => M.closingInterest({ ...l, interest_got: got }, day) / 1000000;
  assert.equal(close('2026-01-10', 0), 1); // same day: the first month is charged
  assert.equal(close('2026-02-10', 0), 1); // on the due date: that month only
  assert.equal(close('2026-02-11', 0), 2); // a new month has begun
  assert.equal(close('2026-04-10', 2000000), 1);
  assert.equal(close('2026-04-10', 5000000), 0);
  const at = (day: string, got: number, paidToday = 0) => {
    const p = M.position({ ...l, interest_got: got } as LoanView, paidToday, day);
    return [p.due_today, p.behind, p.interest_due, p.balance, p.next_due];
  };
  assert.deepEqual(at('2026-02-09', 0), [0, 0, 0, 10000000, '2026-02-10']);
  assert.deepEqual(at('2026-02-10', 0), [1000000, 0, 1000000, 11000000, '2026-02-10']);
  assert.deepEqual(at('2026-02-11', 0), [0, 1000000, 1000000, 11000000, '2026-02-10']);
  assert.deepEqual(at('2026-02-10', 1000000, 1000000), [1000000, 0, 0, 10000000, '2026-03-10']);
  assert.deepEqual(at('2026-03-10', 400000), [1000000, 600000, 1600000, 11600000, '2026-02-10']);
});

test('monthly loan: 10,000 a month, then 1,10,000 to close', async () => {
  const mp = ok(await meena('GET', '/plans')).plans.find((p: Plan) => p.kind === 'monthly');
  assert.deepEqual([mp.principal, mp.monthly], [10000000, 1000000]);
  const start = M.addMonths(T, -2),
    before = ok(await lender('GET', '/summary'));
  const id = ok(await meena('POST', '/loans', { client_id: cid(), plan_id: mp.id, start_date: T, borrower: person(21) })).borrower_id;
  refuse(
    await meena('POST', '/loans', { client_id: cid(), kind: 'monthly', principal: 10000, monthly: 20000, start_date: T, borrower_id: id }),
    400,
    /cannot be more than the loan/,
  );
  const b2 = ok(
    await lender('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: 10000000,
      monthly: 1000000,
      start_date: start,
      agent_id: meenaId,
      borrower: person(22),
    }),
  ).borrower_id;
  const see = async () => ok(await meena('GET', '/borrowers/' + b2)).loans[0];
  let l = await see();
  const months = M.monthsBegun(start, T);
  const pay = (who: Client, o: object) => who('POST', '/collections', { client_id: cid(), loan_id: l.id, date: T, ...o });
  refuse(await ravi('POST', '/collections', { client_id: cid(), loan_id: l.id, date: T, amount: 1000000 }), 404);
  refuse(await pay(meena, { amount: 11000000 }), 400, /3 months/); // forgot to choose the closing option
  ok(await pay(meena, { amount: (months - 1) * 1000000 }));
  l = await see();
  assert.deepEqual([l.status, l.interest_got, l.principal_back, l.principal], ['active', (months - 1) * 1000000, 0, 10000000]);
  refuse(await pay(meena, { amount: 10900000, close: true }), 400, /1,10,000 is needed.*office/);
  refuse(await pay(meena, { amount: 11000100, close: true }), 400, /closes this loan/);
  refuse(await pay(lender, { amount: 11000000, close: true, date: M.addDays(T, -1) }), 400, /later collection/);
  ok(await pay(meena, { amount: 11000000, close: true }));
  l = await see();
  assert.deepEqual([l.status, l.balance, l.principal_back, l.interest_got], ['closed', 0, 10000000, months * 1000000]);
  assert.deepEqual(
    l.entries.map((e: Entry) => [e.principal, e.interest]),
    [
      [0, (months - 1) * 1000000],
      [10000000, 1000000],
    ],
  );
  refuse(await pay(meena, { amount: 1000000 }), 400, /already fully paid/);
  const s = ok(await lender('GET', '/summary'));
  assert.equal(s.out - before.out, 10000000); // only the first loan is still out
  assert.equal(s.interest - before.interest, months * 1000000);
  assert.equal(s.to_collect - before.to_collect, 10000000);
  assert.match((await lender('GET', '/report.csv')).body, /100000,10000,110000,\d+,0,Monthly interest/);
  // cancelling the closing entry opens the loan again; the office may then accept less interest
  ok(await lender('POST', `/collections/${l.entries.at(-1).id}/void`, { reason: 'Cheque returned' }));
  l = await see();
  assert.deepEqual([l.status, l.principal_back, l.interest_got], ['active', 0, (months - 1) * 1000000]);
  ok(await pay(lender, { amount: 10500000, close: true }));
  l = await see();
  assert.deepEqual([l.status, l.entries.at(-1).principal, l.entries.at(-1).interest], ['closed', 10000000, 500000]);
  assert.match(ok(await lender('GET', '/settings')).activity[0].action, /5,000 less interest/);
});

test('expenses come out of interest and only the lender sees them', async () => {
  const add = (o: object, who = lender) => who('POST', '/expenses', { client_id: cid(), category: 'rent', amount: 800000, date: T, ...o });
  for (const [m, p] of [
    ['GET', '/expenses'],
    ['GET', '/expenses.csv'],
    ['POST', '/expenses'],
    ['POST', '/expenses/1/delete'],
  ])
    refuse(await meena(m, p), 403);
  const one = { client_id: cid() };
  ok(await add(one));
  assert.equal(ok(await add(one)).repeat, true);
  ok(await add({ category: 'emi', amount: 500000 }));
  ok(await add({ category: 'salary', amount: 1200000, note: 'Clerk' }));
  refuse(await add({ category: 'other', amount: 100 }), 400, /what this expense/);
  ok(await add({ category: 'other', amount: 25000, note: '=Tea' }));
  refuse(await add({ category: 'food' }), 400, /type/);
  refuse(await add({ amount: -800000 }), 400);
  refuse(await add({ date: day(1) }), 400, /future/);
  let b = ok(await lender('GET', `/expenses?from=${T}&to=${T}`));
  assert.deepEqual(b.by, { emi: 500000, rent: 800000, salary: 1200000, other: 25000 });
  assert.equal(b.total, 2525000);
  const s = ok(await lender('GET', '/summary'));
  assert.equal(b.all.interest, s.interest);
  assert.equal(b.all.expenses, s.expenses);
  assert.equal(s.expenses, 2525000);
  assert.equal(b.interest, ok(await lender('GET', '/report')).total.interest);
  const csv = (await lender('GET', `/expenses.csv?from=${T}&to=${T}`)).body;
  assert.match(csv, /Salary paid,Clerk,12000/);
  assert.match(csv, /'=Tea/);
  assert.match(csv, /Total expenses,,25250/);
  ok(await lender('POST', `/expenses/${b.rows.find((r: Expense) => r.category === 'emi').id}/delete`));
  assert.equal(ok(await lender('GET', '/expenses')).all.expenses, 2025000);
});

test('customer ID is unique, permanent, searchable and kept to the right agent', async () => {
  const add = (who: Client, k: number) =>
    who('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(k) }).then(r => ok(r).borrower_id);
  const a = await add(ravi, 31),
    b = await add(meena, 32);
  assert.ok(b > a);
  const code = 'C' + String(a).padStart(4, '0');
  for (const q of [code, code.toLowerCase(), 'c' + a, String(a)]) assert.equal(ok(await lender('GET', '/borrowers?q=' + q)).borrowers[0].id, a, q);
  assert.equal(ok(await ravi('GET', '/borrowers?q=' + code)).borrowers[0].id, a);
  assert.equal(ok(await meena('GET', '/borrowers?q=' + code)).borrowers.length, 0);
  // a second loan and a new agent do not change it
  ok(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower_id: a }));
  ok(await lender('PUT', '/borrowers/' + a, { ...person(31), aadhaar: '', agent_id: meenaId }));
  assert.equal(ok(await meena('GET', '/borrowers?q=' + code)).borrowers[0].name, 'Borrower 31');
  const same = await lender('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, agent_id: meenaId, borrower: person(31) });
  refuse(same, 409, new RegExp(code));
  assert.match((await lender('GET', '/report.csv')).body, /Customer ID,Name of borrower[^]*,C\d{4},/);
});

test('receipt setting is on by default and the lender can switch it off', async () => {
  assert.equal(ok(await meena('GET', '/me')).receipts, 'ask');
  ok(await lender('PUT', '/settings', { business: 'Test Finance', aadhaar_mode: 'full', receipts: 'off' }));
  assert.equal(ok(await meena('GET', '/me')).receipts, 'off');
  ok(await lender('PUT', '/settings', { business: 'Test Finance', aadhaar_mode: 'full', receipts: 'ask' }));
  refuse(await meena('PUT', '/settings', { business: 'X Y', receipts: 'off' }), 403);
});

test('cash the office pays or receives itself is not counted with the agent', async () => {
  const before = ok(await lender('GET', '/agents/' + meenaId)).agent.cash;
  const id = ok(
    await lender('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: 3000000,
      monthly: 300000,
      start_date: M.addMonths(T, -1),
      agent_id: meenaId,
      cash_by: 'office',
      borrower: person(41),
    }),
  ).borrower_id;
  let l = ok(await lender('GET', '/borrowers/' + id)).loans[0];
  assert.equal(l.office_cash, 1);
  assert.equal(ok(await lender('GET', '/agents/' + meenaId)).agent.cash, before);
  ok(await lender('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 300000, date: T, cash_by: 'agent' }));
  let a = ok(await lender('GET', '/agents/' + meenaId)).agent;
  assert.equal(a.cash, before + 300000); // the 3,000 interest stays with the agent
  assert.equal(ok(await meena('GET', '/my-record')).book.cash, before + 300000);
  refuse(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: before + 300100, date: T }), 400, /cannot receive more/);
  ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: 300000, date: T, note: 'Interest' }));
  a = ok(await lender('GET', '/agents/' + meenaId)).agent;
  assert.equal(a.cash, before); // until the office receives it
  assert.equal(a.to_collect - ok(await lender('GET', '/agents/' + meenaId)).agent.to_collect, 0);
  ok(await lender('POST', `/loans/${l.id}/cash-by`, { office: false }));
  assert.equal(ok(await lender('GET', '/agents/' + meenaId)).agent.cash, before - 3000000); // what the user saw
  ok(await lender('POST', `/loans/${l.id}/cash-by`, { office: true }));
  refuse(await meena('POST', `/loans/${l.id}/cash-by`, { office: false }), 403);
  ok(await lender('POST', '/collections', { client_id: cid(), loan_id: l.id, amount: 100, date: T })); // office collected
  assert.equal(ok(await meena('GET', '/my-record')).book.cash, before);
  assert.match(ok(await lender('GET', '/borrowers/' + id)).loans[0].entries.at(-1).office_cash + '', /1/);
});

test('only a borrower with no loan records can be deleted, and the ID is never reused', async () => {
  const mk = (k: number, who = lender) =>
    who('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, agent_id: meenaId, borrower: person(k) }).then(r => ok(r).borrower_id);
  const keep = await mk(42),
    gone = await mk(43);
  const l = ok(await lender('GET', '/borrowers/' + gone)).loans[0];
  refuse(await lender('POST', `/borrowers/${gone}/delete`), 400, /loan records/);
  refuse(await meena('POST', `/borrowers/${gone}/delete`), 403);
  ok(await lender('POST', `/loans/${l.id}/cancel`));
  assert.equal(ok(await lender('GET', '/borrowers?q=Borrower 43')).borrowers[0].can_delete, 1);
  assert.equal(ok(await lender('GET', '/borrowers?q=Borrower 42')).borrowers[0].can_delete, 0);
  ok(await lender('POST', `/borrowers/${gone}/delete`));
  refuse(await lender('GET', '/borrowers/' + gone), 404);
  refuse(await lender('POST', `/borrowers/${gone}/delete`), 404);
  assert.match(ok(await lender('GET', '/settings')).activity[0].action, new RegExp(`Deleted borrower Borrower 43 \\(C${String(gone).padStart(4, '0')}\\)`));
  const again = await mk(43); // same Aadhaar can be added again, with a new ID
  assert.ok(again > gone && keep < gone);
});

test('switching to last 4 digits erases the full numbers', async () => {
  ok(await lender('PUT', '/settings', { business: 'Test Finance', aadhaar_mode: 'last4' }));
  assert.equal(ok(await lender('GET', '/settings')).full_aadhaar, 0);
  refuse(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(6) }), 400, /last 4/);
  ok(await ravi('POST', '/loans', { client_id: cid(), plan_id: plan.id, start_date: T, borrower: person(6, { aadhaar: '4321' }) }));
});

test('switching an agent off logs them out at once', async () => {
  ok(await lender('PUT', '/agents/' + raviId, { name: 'Ravi', mobile: '9876543210', active: false }));
  refuse(await ravi('GET', '/today'), 401);
  refuse(await ravi('POST', '/login', { login_id: 'ravi', password: 'ravi-pass-1' }), 403, /switched off/);
});

test('password guessing is stopped', async () => {
  for (let i = 0; i < 6; i++) refuse(await stranger('POST', '/login', { login_id: 'owner', password: 'guess' + i }), 401);
  refuse(await stranger('POST', '/login', { login_id: 'owner', password: 'owner-pass-1' }), 429, /Too many/);
});

test('the bot check guards the login when its keys are set', async t => {
  assert.equal(turnstileKeys({}), null);
  assert.throws(() => turnstileKeys({ TURNSTILE_SITE_KEY: 'site' }), /both/);
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'saudin-bot-'));
  const s = open(own);
  t.after(() => {
    s.db.close();
    fs.rmSync(own, { recursive: true, force: true });
  });
  const handle = api(s, { demo: false, setupCode: 'CODE', turnstile: turnstileKeys({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' }) });
  const send = (path: string, body: Record<string, unknown> | null, method = 'POST') =>
    handle({ method, path, query: new URLSearchParams(), body, token: undefined, source: 'x' });
  await send('/api/setup', { code: 'CODE', business: 'Bot Test', name: 'Owner', login_id: 'owner', password: 'owner-pass-1' });
  const me = await send('/api/me', null, 'GET');
  assert.equal((me as { turnstile?: string }).turnstile, 'site');
  assert.ok(!JSON.stringify(me).includes('secret'));

  // Cloudflare is played by this stand-in, so the test needs no internet.
  let answer: object | null = { success: true };
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    if (!answer) throw new Error('offline');
    return Response.json(answer);
  });
  t.mock.method(console, 'error', () => {});
  const login = (token?: string) => send('/api/login', { login_id: 'owner', password: 'owner-pass-1', 'cf-turnstile-response': token });
  await assert.rejects(login(), { status: 403 });
  assert.equal(calls.mock.callCount(), 0);
  assert.ok((await login('good')).session);
  answer = { success: false, 'error-codes': ['timeout-or-duplicate'] };
  await assert.rejects(login('used'), { status: 403 });
  answer = { success: false, 'error-codes': ['invalid-input-secret'] };
  await assert.rejects(login('good'), { status: 503 });
  answer = null;
  await assert.rejects(login('good'), { status: 503 });
});

test('a daily backup opens as a working record', () => {
  const f = path.join(dir, 'backups', `ledger-${T}.db`);
  assert.ok((new DatabaseSync(f).prepare('SELECT COUNT(*) n FROM plans').get()!.n as number) > 0);
});

test('only the lender, with the password, can download a backup', async () => {
  refuse(await stranger('POST', '/backups/download', { current: 'owner-pass-1' }), 401);
  refuse(await meena('GET', '/backups'), 403);
  refuse(await meena('POST', '/backups/download', { current: 'meena-pass-1' }), 403);
  assert.equal(ok(await lender('GET', '/summary')).backup.overdue, true);
  refuse(await lender('POST', '/backups/download', {}), 400, /password/);
  refuse(await lender('POST', '/backups/download', { current: 'owner-pass-1', name: '../../aadhaar.key' }), 404);
  const r = await lender('POST', '/backups/download', { current: 'owner-pass-1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.slice(0, 2), 'PK');
  assert.equal(ok(await lender('GET', '/summary')).backup.overdue, false);
  assert.match(ok(await lender('GET', '/settings')).activity[0].action, /Downloaded backup/);
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'backups')).filter(f => /tmp|part/.test(f)),
    [],
  );
});

test('weekly zips: one a week, catches up after a closed Sunday, keeps 12', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'saudin-week-')),
    s = open(d);
  const dates = () => s.backups.list().map(b => b.date);
  await s.backups.run('2026-12-20');
  assert.deepEqual(dates(), []); // nothing to protect yet
  s.run("INSERT INTO users (id, role, name, login_id, pass_hash, created_at) VALUES (1, 'agent', 'A', 'a', 'x', 'x')");
  s.run(
    "INSERT INTO borrowers (id, agent_id, name, dob, address, aadhaar_last4, aadhaar_consent_at, mobile, created_at) VALUES (1, 1, 'B', 'x', 'x', '1234', 'x', 'x', 'x')",
  );
  s.run(
    "INSERT INTO loans (borrower_id, given_by, total, principal, interest, daily, days, start_date, created_at) VALUES (1, 1, 100, 100, 0, 1, 100, '2026-12-01', 'x')",
  );
  await s.backups.run('2026-12-17');
  assert.deepEqual(dates(), ['2026-12-17']); // Thursday: the first one
  await s.backups.run('2026-12-19');
  assert.equal(dates().length, 1); // Saturday: same week
  await s.backups.run('2026-12-20');
  await s.backups.run('2026-12-21');
  assert.deepEqual(dates(), ['2026-12-20', '2026-12-17']); // Sunday, and not again on Monday
  await s.backups.run('2026-12-29');
  assert.equal(dates()[0], '2026-12-29'); // closed on Sunday the 27th
  await s.backups.run('2026-12-30');
  assert.equal(dates().length, 3);
  for (let i = 1; i <= 14; i++) await s.backups.run(M.addDays('2026-12-27', i * 7));
  assert.equal(dates().length, 12);
  assert.equal(dates()[0], '2027-04-04');
  assert.equal(s.backups.problem(), null);
  s.db.close();
});

test('cash with an agent never goes below zero', async () => {
  const { agent, cash } = ok(await lender('GET', '/agents/' + raviId));
  const held = agent.cash,
    more = held + 100;
  assert.ok(held < FLOAT);
  // a loan the agent pays out
  refuse(
    await lender('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: more,
      monthly: 100,
      start_date: T,
      agent_id: raviId,
      cash_by: 'agent',
      borrower: person(70, { aadhaar: aadhaar(70).slice(-4) }),
    }),
    400,
    /has only/,
  );
  // a loan the office paid, then marked as paid by the agent
  const id = ok(
    await lender('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: more,
      monthly: 100,
      start_date: T,
      agent_id: raviId,
      cash_by: 'office',
      borrower: person(71, { aadhaar: aadhaar(71).slice(-4) }),
    }),
  ).borrower_id;
  const l = ok(await lender('GET', '/borrowers/' + id)).loans[0];
  refuse(await lender('POST', `/loans/${l.id}/cash-by`, { office: false }), 400, /has only/);
  ok(await lender('POST', `/loans/${l.id}/cancel`, {}));
  // removing cash the office gave
  refuse(await lender('POST', `/cash/${cash.find((m: CashMove) => m.kind === 'given' && m.amount > held).id}/delete`, {}), 400, /below zero/);
  assert.equal(ok(await lender('GET', '/agents/' + raviId)).agent.cash, held);
});

test('an agent can give a loan on their own terms', async () => {
  const daily = ok(
    await meena('POST', '/loans', {
      client_id: cid(),
      total: 120000,
      principal: 100000,
      days: 60,
      start_date: T,
      borrower: person(80, { aadhaar: aadhaar(80).slice(-4) }),
    }),
  );
  const d = ok(await meena('GET', '/borrowers/' + daily.borrower_id)).loans[0];
  assert.deepEqual([d.total, d.principal, d.days, d.daily], [120000, 100000, 60, 2000]);
  const monthly = ok(
    await meena('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: 500000,
      monthly: 25000,
      start_date: T,
      borrower: person(81, { aadhaar: aadhaar(81).slice(-4) }),
    }),
  );
  const m = ok(await meena('GET', '/borrowers/' + monthly.borrower_id)).loans[0];
  assert.deepEqual([m.kind, m.principal, m.monthly], ['monthly', 500000, 25000]);
});

test('interest with the agent goes up when they collect it and down when the office receives cash', async () => {
  const book = async () => ok(await lender('GET', '/agents/' + meenaId)).agent;
  let a = await book();
  if (a.interest_held) ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: a.interest_held, date: T }));
  assert.equal((await book()).interest_held, 0);
  const bid = ok(
    await meena('POST', '/loans', {
      client_id: cid(),
      kind: 'monthly',
      principal: 400000,
      monthly: 30000,
      start_date: T,
      borrower: person(82, { aadhaar: aadhaar(82).slice(-4) }),
    }),
  ).borrower_id;
  const loan = ok(await meena('GET', '/borrowers/' + bid)).loans[0];
  ok(await meena('POST', '/collections', { client_id: cid(), loan_id: loan.id, amount: 30000, date: T }));
  assert.equal((await book()).interest_held, 30000);
  assert.equal(ok(await meena('GET', '/my-record')).book.interest_held, 30000);
  ok(await lender('POST', `/agents/${meenaId}/cash`, { kind: 'returned', amount: 10000, date: T }));
  a = await book();
  assert.equal(a.interest_held, 20000);
  assert.ok(a.interest_held <= a.cash);
});

test('the dashboard agrees with the loans and the report, and only the lender sees it', async () => {
  refuse(await meena('GET', '/dashboard'), 403);
  const sum = (rows: Record<string, number>[], k: string) => rows.reduce((n, r) => n + r[k]!, 0);
  const d = ok(await lender('GET', '/dashboard?from=all')),
    report = ok(await lender('GET', `/report?from=${d.from}&to=${d.to}`));
  assert.ok(d.loans.length > 5);
  assert.equal(d.period.collected, sum(report.rows, 'amount'));
  assert.equal(d.period.interest, sum(report.rows, 'interest'));
  for (const k of ['lent', 'collected', 'principal', 'interest']) assert.equal(sum(d.series, k), d.period[k], k);
  assert.equal(d.series.at(-1).out, d.now.out);
  assert.equal(d.now.lent, d.now.back + d.now.out);
  for (const k of ['out', 'behind']) {
    assert.equal(sum(d.loans, k), d.now[k]);
    assert.equal(sum(d.agents, k), d.now[k]);
  }

  // Money already out before the dates begin still counts, and the filters split the loans with none lost.
  assert.equal(ok(await lender('GET', `/dashboard?from=${T}`)).series.at(-1).out, d.now.out);
  const count = async (q: string) => ok(await lender('GET', '/dashboard?' + q)).loans.length;
  assert.equal((await count('kind=daily')) + (await count('kind=monthly')), d.loans.length);
  assert.equal((await count('state=ontime')) + (await count('state=behind')) + (await count('state=paid')), d.loans.length);
  assert.ok(ok(await lender('GET', '/dashboard?agent=' + raviId)).agents.every((a: AgentTotals) => a.id === raviId));

  refuse(await lender('GET', `/dashboard?from=${T}&to=${day(-1)}`), 400, /before the To date/);
  refuse(await lender('GET', '/dashboard?to=' + day(1)), 400, /future/);
  refuse(await lender('GET', '/dashboard?kind=weekly'), 400, /loan type/);
});
