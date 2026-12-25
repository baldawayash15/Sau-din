// Made-up people and loans, so the app can be tried without entering anything real.
// Demo Aadhaar numbers start with 1, which UIDAI never issues.
import { hashPassword } from './auth.ts';
import * as M from './money.ts';
import type { SQLInputValue } from 'node:sqlite';
import type { Store } from './db.ts';
import type { CashKind, Role } from './types.ts';

const AGENTS = [
  ['Ravi Shinde', 'ravi'],
  ['Suresh Pawar', 'suresh'],
  ['Meena Jadhav', 'meena'],
  ['Imran Shaikh', 'imran'],
  ['Kiran More', 'kiran'],
];
const FIRST = [
  'Anita',
  'Prakash',
  'Lata',
  'Ganesh',
  'Farida',
  'Vijay',
  'Sunita',
  'Mahesh',
  'Rekha',
  'Santosh',
  'Asha',
  'Dilip',
  'Nasreen',
  'Balu',
  'Kavita',
  'Ramesh',
  'Shobha',
  'Arjun',
  'Usha',
  'Salim',
];
const LAST = ['Kale', 'Gaikwad', 'Yadav', 'Chavan', 'Khan', 'Salunkhe', 'Bhosale', 'Mane', 'Thorat', 'Patil', 'Kamble', 'Pathan', 'Deshmukh', 'Sawant'];
const PLACE = [
  'Vegetable stall 14, Mandai Market',
  'Tea stall, Bus Stand Road',
  'Tailoring shop, Shivaji Chowk',
  'Flower stall, Temple Lane',
  'Kirana shop, Station Road',
  'Cycle repair, Nehru Nagar',
  'Fruit cart, Gandhi Chowk',
  'Mobile shop, Main Bazaar',
  'Snack cart, College Road',
  'Chappal shop, Old Market',
];

export default async function seed(store: Store) {
  const { run, tx } = store;
  if (store.setting('demo_version') === '5') return;
  // Demo data from an older version of the app is replaced, so new features have something to show.
  tx(() => {
    for (const t of ['activity', 'sessions', 'expenses', 'cash_moves', 'collections', 'loans', 'borrowers', 'users']) run(`DELETE FROM ${t}`);
    store.setSetting('demo_version', '5');
  });
  const pass = await hashPassword('demo1234');
  let s = 20;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const day = M.today(),
    at = new Date().toISOString();
  const add = (sql: string, ...p: SQLInputValue[]) => Number(run(sql, ...p).lastInsertRowid);

  tx(() => {
    store.setSetting('business', 'Shree Finance');
    const user = (role: Role, name: string, id: string, mobile: string) =>
      add('INSERT INTO users (role, name, login_id, mobile, pass_hash, created_at) VALUES (?,?,?,?,?,?)', role, name, id, mobile, pass, at);
    user('lender', 'Demo Lender', 'lender', '6000000000');
    let n = 0,
      e = 0;
    const used = new Set<string>();
    const agentIds: number[] = [];
    AGENTS.forEach(([name, id], ai) => {
      const agent = (agentIds[ai] = user('agent', name, id, '60000000' + (10 + ai)));
      let lentOut = 0,
        gotInterest = 0;
      for (let i = 0; i < 8 + (ai % 3); i++) {
        n++;
        let who: string;
        do who = pick(FIRST) + ' ' + pick(LAST);
        while (used.has(who));
        used.add(who);
        const aad = '1' + String(10000000000 + Math.floor(rnd() * 8.9e10)).slice(0, 11);
        const b = add(
          `INSERT INTO borrowers (agent_id, name, dob, address, aadhaar_enc, aadhaar_hash, aadhaar_last4, aadhaar_consent_at, pan, mobile, alt_mobile, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          agent,
          who,
          `${1965 + Math.floor(rnd() * 35)}-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}`,
          pick(PLACE),
          store.seal(aad),
          store.fingerprint(aad),
          aad.slice(-4),
          at,
          rnd() < 0.6 ? `DEMPX${1000 + n}Z` : null,
          '6000001' + String(n).padStart(3, '0'),
          rnd() < 0.5 ? '6000002' + String(n).padStart(3, '0') : null,
          at,
        );
        const total = pick([10000, 10000, 10000, 15000, 15000, 20000, 25000]) * 100,
          principal = total * 0.8,
          daily = total / 100;
        const age = n % 13 === 0 ? 104 : 2 + Math.floor(rnd() * 96);
        const start = M.addDays(day, -age);
        const loan = add(
          `INSERT INTO loans (borrower_id, given_by, total, principal, interest, daily, days, start_date, created_at) VALUES (?,?,?,?,?,?,100,?,?)`,
          b,
          agent,
          total,
          principal,
          total - principal,
          daily,
          start,
          at,
        );
        lentOut += principal;
        const habit = rnd() < 0.7 ? 0.98 : 0.84;
        let paid = 0,
          missed = 0;
        for (let d = 1; d <= Math.min(age, 100) && paid < total; d++) {
          const date = M.addDays(start, d);
          if (date === day && rnd() > 0.55 - ai * 0.06) continue;
          if (date !== day && rnd() > habit) {
            missed++;
            continue;
          }
          let amount = daily;
          if (missed && rnd() < 0.3) {
            amount += daily;
            missed--;
          }
          amount = Math.min(amount, total - paid);
          const part = M.split({ total, principal }, paid, amount);
          add(
            `INSERT INTO collections (loan_id, agent_id, client_id, date, amount, principal, interest, recorded_by, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)`,
            loan,
            agent,
            'demo-entry-' + String(++e).padStart(8, '0'),
            date,
            amount,
            part.principal,
            part.interest,
            agent,
            at,
          );
          paid += amount;
          gotInterest += part.interest;
        }
        if (paid >= total) run("UPDATE loans SET status = 'closed' WHERE id = ?", loan);
      }
      const given = Math.ceil(lentOut / 1e6) * 1e6;
      const cash = (d: number, kind: CashKind, amount: number) =>
        add('INSERT INTO cash_moves (agent_id, date, kind, amount, created_at) VALUES (?,?,?,?,?)', agent, M.addDays(day, d), kind, amount, at);
      cash(-105, 'given', given);
      const back = Math.floor((given - lentOut + gotInterest) / 100000) * 100000 - 200000;
      if (back > 0) {
        cash(-30, 'returned', Math.floor(back / 200000) * 100000);
        cash(-1, 'returned', back - Math.floor(back / 200000) * 100000);
      }
    });

    // Monthly interest loans: one on time with interest due today, one a month behind, one fully returned.
    (
      [
        ['Harish Oswal', 0, 4, 3, false],
        ['Vandana Kulkarni', 1, 3, 1, false],
        ['Yusuf Attar', 2, 2, 2, true],
      ] as const
    ).forEach(([who, ai, age, months, closed], i) => {
      const agent = agentIds[ai],
        lakh = 10000000,
        tenK = 1000000,
        aad = '19999999900' + i;
      const start = M.addDays(M.addMonths(day, -age), i === 0 ? 0 : -5);
      const b = add(
        `INSERT INTO borrowers (agent_id, name, dob, address, aadhaar_enc, aadhaar_hash, aadhaar_last4, aadhaar_consent_at, pan, mobile, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        agent,
        who,
        '1974-06-1' + i,
        pick(PLACE),
        store.seal(aad),
        store.fingerprint(aad),
        aad.slice(-4),
        at,
        `DEMPM200${i}Z`,
        '600000300' + i,
        at,
      );
      const loan = add(
        `INSERT INTO loans (borrower_id, given_by, kind, total, principal, interest, daily, days, monthly, start_date, status, created_at) VALUES (?,?,'monthly',?,?,0,0,0,?,?,?,?)`,
        b,
        agent,
        lakh,
        lakh,
        tenK,
        start,
        closed ? 'closed' : 'active',
        at,
      );
      add('INSERT INTO cash_moves (agent_id, date, kind, amount, note, created_at) VALUES (?,?,?,?,?,?)', agent, start, 'given', lakh, 'For monthly loan', at);
      for (let k = 1; k <= months; k++) {
        const last = closed && k === months,
          date = M.addMonths(start, k),
          amount = tenK + (last ? lakh : 0);
        add(
          `INSERT INTO collections (loan_id, agent_id, client_id, date, amount, principal, interest, closes, recorded_by, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          loan,
          agent,
          'demo-entry-' + String(++e).padStart(8, '0'),
          date,
          amount,
          last ? lakh : 0,
          tenK,
          last ? 1 : 0,
          agent,
          at,
        );
        add(
          'INSERT INTO cash_moves (agent_id, date, kind, amount, note, created_at) VALUES (?,?,?,?,?,?)',
          agent,
          date,
          'returned',
          tenK,
          'Monthly interest',
          at,
        );
      }
    });

    // A loan entered by mistake and cancelled, so Delete can be tried.
    const oops = '199999998880';
    const ob = add(
      `INSERT INTO borrowers (agent_id, name, dob, address, aadhaar_enc, aadhaar_hash, aadhaar_last4, aadhaar_consent_at, mobile, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      agentIds[0],
      'Test Entry Mistake',
      '1990-01-01',
      'Entered twice by mistake',
      store.seal(oops),
      store.fingerprint(oops),
      oops.slice(-4),
      at,
      '6000009999',
      at,
    );
    add(
      `INSERT INTO loans (borrower_id, given_by, total, principal, interest, daily, days, start_date, status, created_at) VALUES (?,?,1000000,800000,200000,10000,100,?,'cancelled',?)`,
      ob,
      agentIds[0],
      day,
      at,
    );

    const first = day.slice(0, 8) + '01';
    for (const [d, c, rupees, note] of [
      [M.addMonths(first, -1), 'rent', 8000, null],
      [M.addMonths(first, -1), 'salary', 12000, 'Office assistant'],
      [M.addDays(first, -20), 'emi', 6500, 'Two-wheeler loan'],
      [first, 'rent', 8000, null],
      [first, 'salary', 12000, 'Office assistant'],
      [first, 'other', 850, 'Receipt books and printing'],
      [day, 'emi', 6500, 'Two-wheeler loan'],
    ] as [string, string, number, string | null][]) {
      add('INSERT INTO expenses (date, category, amount, note, created_at) VALUES (?,?,?,?,?)', d, c, rupees * 100, note, at);
    }
  });
}
