import * as C from './check.ts';
import * as M from './money.ts';
import * as A from './auth.ts';
import { proveHuman, type Turnstile } from './turnstile.ts';
import type { SQLInputValue } from 'node:sqlite';
import type { Store } from './db.ts';
import type {
  AgentBook,
  AgentReply,
  AgentsReply,
  AgentTotals,
  BackupsReply,
  BackupState,
  Borrower,
  BorrowerListRow,
  BorrowerReply,
  BorrowerRow,
  BorrowersReply,
  CashMove,
  DashboardAgent,
  DashboardReply,
  DashboardTotals,
  Entry,
  Expense,
  ExpenseKind,
  ExpensesReply,
  Loan,
  LoanRow,
  LoanState,
  LoanView,
  LoanWithEntries,
  MeReply,
  MyRecordReply,
  NewLoanReply,
  Period,
  Plan,
  PlansReply,
  PlanTerms,
  Received,
  RecordDay,
  ReportReply,
  ReportRow,
  Role,
  SettingsReply,
  Split,
  Step,
  SummaryReply,
  TodayReply,
  User,
  UserRow,
} from './types.ts';
const { Problem } = C;
const bad: typeof C.bad = C.bad;

type Row = Record<string, SQLInputValue>;
// What a browser sends can be anything, so every value is unknown until lib/check.ts has looked at it.
type Body = Record<string, unknown>;
type Who = { role: 'lender' } | { role: 'agent'; id: number };
export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Body | null;
  token: string | undefined;
  source: string;
}
interface Context {
  user: User;
  body: Body;
  query: URLSearchParams;
  params: Record<string, string>;
  token: string | undefined;
  source: string;
}
type Route = [method: string, pattern: string, roles: Role[] | null, handler: (c: Context) => object | Promise<object>];
/** A login, a file, or plain data that is sent as JSON. */
export interface Reply {
  session?: A.Session;
  csv?: string;
  zip?: Buffer;
  name?: string;
}

const now = () => new Date().toISOString();
const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN');
const EXPENSES: Record<ExpenseKind, string> = { emi: 'EMI paid', rent: 'Office rent', salary: 'Salary paid', other: 'Other expenses' };

const sum = <K extends string>(rows: Record<K, number>[], k: K) => rows.reduce((n, r) => n + r[k], 0);
const amt = (p: number) => p / 100;
// A leading = + - @ would make Excel run the cell as a formula. Plain numbers are safe.
type Cell = string | number | null;
const cell = (v: Cell) => {
  let s = String(v ?? '');
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const csv = (rows: Cell[][]) => '\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n');
// Customer ID shown everywhere: C0048 is borrower record 48. Records are never deleted or renumbered, so it never changes.
const customerId = (id: number) => 'C' + String(id).padStart(4, '0');
const notFound: (what: string) => never = what => {
  throw new Problem(404, `${what} not found.`);
};

export default function api(store: Store, { demo, setupCode, turnstile = null }: { demo: boolean; setupCode: string; turnstile?: Turnstile | null }) {
  const { get, all, run, tx } = store;
  const sessions = A.sessions(store);
  const perSource = A.limiter(6, 10 * 60000);
  const perUser = A.limiter(25, 15 * 60000);
  const log = (user: Pick<User, 'id'>, action: string) => run('INSERT INTO activity (at, user_id, action) VALUES (?, ?, ?)', now(), user.id, action);

  // Asked again before something that a stranger at an unlocked computer must not do.
  async function provePassword(u: UserRow, given: unknown) {
    if (perUser.wait(u.login_id)) throw new Problem(429, 'Too many wrong tries. Wait 15 minutes.');
    if (await A.checkPassword(given ?? '', u.pass_hash)) return;
    perUser.fail(u.login_id);
    bad('Current password is wrong.', 'current');
  }

  // Backups on the office computer do not help if that computer is lost, so remind weekly.
  function backupState(): BackupState {
    const last = store.setting('backup_downloaded_at', '') || null;
    return {
      last_download: last,
      overdue: !!get('SELECT 1 FROM loans') && (!last || Date.now() - Date.parse(last) > 7 * 86400000),
      problem: store.backups.problem(),
    };
  }

  const aadhaarMode = () => store.setting('aadhaar_mode', 'full');
  const hasLender = () => !!get("SELECT 1 FROM users WHERE role = 'lender'");

  // ---------- shared queries ----------

  // Agents see only their own borrowers. Every lookup by id goes through one of these.
  const scope = (user: Who) => (user.role === 'agent' ? user.id : null);
  const account = (user: User) => get<UserRow>('SELECT * FROM users WHERE id = ?', user.id) || notFound('Login');

  function loans(
    user: Who,
    { agentId = null, borrowerId = null, openOnly = false }: { agentId?: number | null; borrowerId?: number | null; openOnly?: boolean } = {},
  ): Loan[] {
    const day = M.today();
    const rows = all<LoanView & { paid_today: number }>(
      `SELECT v.*,
        COALESCE((SELECT SUM(amount) FROM live_collections c WHERE c.loan_id = v.id AND c.date = ?1), 0) AS paid_today
      FROM loan_view v
      WHERE (?2 IS NULL OR v.agent_id = ?2) AND (?3 IS NULL OR v.borrower_id = ?3)
        AND (?4 = 0 OR v.status = 'active' OR EXISTS
          (SELECT 1 FROM live_collections c WHERE c.loan_id = v.id AND c.date = ?1))
      ORDER BY v.borrower COLLATE NOCASE, v.id DESC`,
      day,
      scope(user) ?? agentId,
      borrowerId,
      openOnly ? 1 : 0,
    );
    return rows.map(r => {
      const { client_id, created_at, ...l } = r;
      return { ...l, ...M.position(r, r.paid_today, day) };
    });
  }

  function borrower(user: User, id: unknown): Borrower {
    const b = get<BorrowerRow & { agent: string }>(`SELECT b.*, u.name AS agent FROM borrowers b JOIN users u ON u.id = b.agent_id WHERE b.id = ?`, Number(id));
    if (!b || (scope(user) && b.agent_id !== user.id)) return notFound('Borrower');
    const { aadhaar_enc, aadhaar_hash, ...safe } = b;
    return { ...safe, aadhaar_full: !!aadhaar_enc };
  }

  function loan(user: User, id: unknown): LoanView {
    const l = get<LoanView>('SELECT * FROM loan_view WHERE id = ?', Number(id));
    if (!l || (scope(user) && l.agent_id !== user.id)) return notFound('Loan');
    return l;
  }

  // Re-splits every entry of a loan in date order, and closes or reopens it.
  function settle(loanId: number) {
    const l = get<LoanRow>('SELECT * FROM loans WHERE id = ?', loanId) || notFound('Loan');
    if (l.kind === 'monthly') {
      // Every payment is interest, except the last one, which also brings back the whole loan amount.
      run('UPDATE collections SET principal = closes * ?1, interest = amount - closes * ?1 WHERE loan_id = ?2 AND voided_at IS NULL', l.principal, loanId);
      const done = get('SELECT 1 FROM live_collections WHERE loan_id = ? AND closes = 1', loanId);
      if (l.status !== 'cancelled') run('UPDATE loans SET status = ? WHERE id = ?', done ? 'closed' : 'active', loanId);
      return;
    }
    let paid = 0;
    for (const c of all<{ id: number; amount: number }>('SELECT id, amount FROM live_collections WHERE loan_id = ? ORDER BY date, id', loanId)) {
      const s = M.split(l, paid, c.amount);
      run('UPDATE collections SET principal = ?, interest = ? WHERE id = ?', s.principal, s.interest, c.id);
      paid += c.amount;
    }
    if (l.status !== 'cancelled') run('UPDATE loans SET status = ? WHERE id = ?', paid >= l.total ? 'closed' : 'active', loanId);
  }

  function agentBook(agentId: number | null = null): AgentBook[] {
    const left = new Map<number, number>();
    for (const l of loans({ role: 'lender' }, { agentId })) if (l.status === 'active') left.set(l.agent_id, (left.get(l.agent_id) || 0) + l.balance);
    return (
      all<AgentTotals>(
        `SELECT u.id, u.name, u.login_id, u.mobile, u.active,
        (SELECT COUNT(*) FROM borrowers b WHERE b.agent_id = u.id) AS borrowers,
        (SELECT COUNT(*) FROM loan_view v WHERE v.agent_id = u.id AND v.status = 'active') AS active_loans,
        COALESCE((SELECT SUM(principal) FROM loans l WHERE l.given_by = u.id AND l.status <> 'cancelled'), 0) AS lent,
        COALESCE((SELECT SUM(amount) FROM live_collections c WHERE c.agent_id = u.id), 0) AS collected,
        COALESCE((SELECT SUM(principal) FROM live_collections c WHERE c.agent_id = u.id), 0) AS principal_back,
        COALESCE((SELECT SUM(interest) FROM live_collections c WHERE c.agent_id = u.id), 0) AS interest,
        COALESCE((SELECT SUM(principal) FROM loans l WHERE l.given_by = u.id AND l.status <> 'cancelled' AND l.office_cash = 0), 0) AS lent_by_agent,
        COALESCE((SELECT SUM(amount) FROM live_collections c WHERE c.agent_id = u.id AND c.office_cash = 0), 0) AS collected_by_agent,
        COALESCE((SELECT SUM(interest) FROM live_collections c WHERE c.agent_id = u.id AND c.office_cash = 0), 0) AS interest_by_agent,
        COALESCE((SELECT SUM(amount) FROM cash_moves m WHERE m.agent_id = u.id AND kind = 'given'), 0) AS cash_given,
        COALESCE((SELECT SUM(amount) FROM cash_moves m WHERE m.agent_id = u.id AND kind = 'returned'), 0) AS cash_returned
      FROM users u WHERE u.role = 'agent' AND (?1 IS NULL OR u.id = ?1)
      ORDER BY u.active DESC, u.name COLLATE NOCASE`,
        agentId,
      )
        // The lent amount an agent collects counts as the office's at once. The interest stays with the agent until the office receives it.
        .map(a => {
          const cash = a.cash_given + a.interest_by_agent - a.lent_by_agent - a.cash_returned;
          return { ...a, to_collect: left.get(a.id) || 0, cash, interest_held: Math.max(0, Math.min(cash, interestHeld(a.id))) };
        })
    );
  }

  // Interest the agent collected and has not handed in yet. Going day by day, cash the office
  // receives from the agent pays off their interest first, and the amount never goes below zero.
  function interestHeld(agentId: number) {
    let held = 0;
    for (const e of all<{ date: string; out: number; amount: number }>(
      `SELECT date, 0 AS out, interest AS amount FROM live_collections WHERE agent_id = ?1 AND office_cash = 0 AND interest > 0
        UNION ALL SELECT date, 1, amount FROM cash_moves WHERE agent_id = ?1 AND kind = 'returned'
        ORDER BY date, out`,
      agentId,
    ))
      held = e.out ? Math.max(0, held - e.amount) : held + e.amount;
    return held;
  }

  // Cash with an agent must never go below zero. Refuses `amount` if the agent holds less, saying `then` after what they hold.
  function needCash(user: User, agentId: number, amount: number, then: string, field = 'cash') {
    const a = agentBook(agentId)[0];
    if (amount <= a.cash) return;
    const has = rs(Math.max(a.cash, 0));
    bad(user.role === 'agent' ? `You have only ${has} cash with you. ${then}` : `${a.name} has only ${has} cash. ${then}`, field);
  }

  const agentOrFail = (id: unknown) => get<UserRow>("SELECT * FROM users WHERE id = ? AND role = 'agent'", Number(id)) || notFound('Agent');

  // ---------- borrower details ----------

  function kyc(user: User, body: Body, existing?: Borrower) {
    const mode = aadhaarMode();
    const out: Row & { name: string; pan: string | null } = {
      name: C.text(body.name, 'name', 'Name', 80, 2),
      dob: C.dob(body.dob),
      address: C.text(body.address, 'address', 'Address', 300, 5),
      pan: C.pan(body.pan),
      mobile: C.mobile(body.mobile, 'mobile', 'Mobile number'),
      alt_mobile: C.mobile(body.alt_mobile, 'alt_mobile', 'Alternate mobile number', true),
    };
    if (out.alt_mobile === out.mobile) bad('Alternate mobile must be a different number.', 'alt_mobile');
    type Owner = Pick<BorrowerRow, 'id' | 'name' | 'agent_id'>;
    const clash = (row: Owner | undefined, field: string, label: string) => {
      if (!row || row.id === existing?.id) return;
      const own = !scope(user) || row.agent_id === user.id;
      throw Object.assign(
        new Problem(
          409,
          own
            ? `This ${label} already belongs to ${row.name} (${customerId(row.id)}). Open their page to give a new loan.`
            : `This ${label} is already registered with another agent. Ask the office before lending.`,
          field,
        ),
        own ? { borrower_id: row.id } : {},
      );
    };
    // When editing, a blank Aadhaar box means "leave it as it is".
    if (!existing || String(body.aadhaar ?? '').trim()) {
      const n = C.aadhaar(body.aadhaar, mode);
      out.aadhaar_last4 = n.slice(-4);
      out.aadhaar_enc = mode === 'full' ? store.seal(n) : null;
      out.aadhaar_hash = mode === 'full' ? store.fingerprint(n) : null;
      if (out.aadhaar_hash) clash(get<Owner>('SELECT id, name, agent_id FROM borrowers WHERE aadhaar_hash = ?', out.aadhaar_hash), 'aadhaar', 'Aadhaar number');
    }
    if (out.pan) clash(get<Owner>('SELECT id, name, agent_id FROM borrowers WHERE pan = ?', out.pan), 'pan', 'PAN');
    return out;
  }

  const insert = (table: string, row: Row) => {
    const k = Object.keys(row);
    return Number(run(`INSERT INTO ${table} (${k.join()}) VALUES (${k.map(() => '?').join()})`, ...Object.values(row)).lastInsertRowid);
  };
  const update = (table: string, id: number, row: Row) =>
    run(
      `UPDATE ${table} SET ${Object.keys(row)
        .map(k => k + ' = ?')
        .join()} WHERE id = ?`,
      ...Object.values(row),
      id,
    );

  function terms(body: Body): PlanTerms {
    if (body.plan_id) return get<Plan>('SELECT * FROM plans WHERE id = ?', Number(body.plan_id)) || bad('Choose a loan amount.', 'plan_id');
    return planFrom(body);
  }
  function planFrom(body: Body): PlanTerms {
    if (body.kind === 'monthly') {
      const principal = C.rupees(body.principal, 'm_principal', 'Loan amount');
      const monthly = C.rupees(body.monthly, 'm_monthly', 'Interest each month');
      if (monthly > principal) bad('Interest for one month cannot be more than the loan.', 'm_monthly');
      return { kind: 'monthly', total: principal, principal, days: 0, monthly };
    }
    const total = C.rupees(body.total, 'total', 'Amount to pay back');
    const principal = C.rupees(body.principal, 'principal', 'Cash given');
    const days = body.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 1000) bad('Days must be between 1 and 1000.', 'days');
    if (principal > total) bad('Cash given cannot be more than the amount to pay back.', 'principal');
    if (total % (days * 100)) bad(`${rs(total)} does not divide into whole rupees over ${days} days.`, 'total');
    return { kind: 'daily', total, principal, days, monthly: 0 };
  }

  // ---------- routes ----------
  // [method, pattern, who may call it, handler({ user, body, query, params })]
  const lender: Role[] = ['lender'],
    both: Role[] = ['lender', 'agent'],
    agent: Role[] = ['agent'],
    anyone = null;

  const routes: Route[] = [
    [
      'GET',
      '/api/me',
      anyone,
      ({ user }): MeReply => ({
        user,
        demo,
        needs_setup: !hasLender(),
        business: store.setting('business', 'Sau Din'),
        aadhaar_mode: aadhaarMode(),
        today: M.today(),
        receipts: store.setting('receipts', 'ask'),
        turnstile: turnstile?.siteKey ?? null,
      }),
    ],

    [
      'POST',
      '/api/setup',
      anyone,
      async ({ body, source }) => {
        if (hasLender()) throw new Problem(409, 'Setup is already done. Log in instead.');
        if (perSource.wait(source)) throw new Problem(429, 'Too many wrong tries. Wait 10 minutes.');
        if (
          String(body.code ?? '')
            .trim()
            .toUpperCase() !== setupCode
        ) {
          perSource.fail(source);
          bad('That is not the setup code shown in the server window.', 'code');
        }
        const row = {
          role: 'lender',
          name: C.text(body.name, 'name', 'Your name', 80, 2),
          login_id: C.loginId(body.login_id),
          pass_hash: await A.hashPassword(C.password(body.password)),
          created_at: now(),
        };
        const business = C.text(body.business, 'business', 'Business name', 60, 2);
        const id = tx(() => {
          if (hasLender()) throw new Problem(409, 'Setup is already done. Log in instead.');
          store.setSetting('business', business);
          return insert('users', row);
        });
        return { session: sessions.start({ id, role: 'lender' }) };
      },
    ],

    [
      'POST',
      '/api/login',
      anyone,
      async ({ body, source }) => {
        const name = String(body.login_id ?? '')
          .trim()
          .toLowerCase()
          .slice(0, 60);
        const k = source + '|' + name;
        const wait = Math.max(perSource.wait(k), perUser.wait(name));
        if (wait) throw new Problem(429, `Too many wrong tries. Wait ${wait} minute${wait > 1 ? 's' : ''} and try again.`);
        if (turnstile) await proveHuman(turnstile, body['cf-turnstile-response']);
        const u = get<UserRow>('SELECT * FROM users WHERE login_id = ?', name);
        const ok = await A.checkPassword(body.password ?? '', u?.pass_hash || A.DUMMY);
        if (!u || !ok) {
          perSource.fail(k);
          perUser.fail(name);
          throw new Problem(401, 'Login ID or password is wrong.');
        }
        if (!u.active) throw new Problem(403, 'This login is switched off. Contact the office.');
        perSource.clear(k);
        perUser.clear(name);
        return { session: sessions.start(u) };
      },
    ],

    [
      'POST',
      '/api/logout',
      both,
      ({ token }) => {
        sessions.end(token);
        return { session: { token: '', maxAge: 0 } };
      },
    ],

    [
      'POST',
      '/api/password',
      both,
      async ({ user, body }) => {
        const u = account(user);
        await provePassword(u, body.current);
        const hash = await A.hashPassword(C.password(body.password));
        run('UPDATE users SET pass_hash = ? WHERE id = ?', hash, u.id);
        sessions.endAll(u.id);
        return { session: sessions.start(u) };
      },
    ],

    // ----- office -----

    [
      'GET',
      '/api/summary',
      lender,
      ({ user }): SummaryReply => {
        const day = M.today();
        const book = agentBook();
        const open = loans(user, { openOnly: true });
        const t = get<Received>(
          `SELECT COALESCE(SUM(amount),0) amount, COALESCE(SUM(principal),0) principal, COALESCE(SUM(interest),0) interest
        FROM live_collections WHERE date = ?`,
          day,
        )!;
        const given = get<{ n: number; amount: number }>(
          `SELECT COUNT(*) n, COALESCE(SUM(principal),0) amount FROM loans WHERE start_date = ? AND status <> 'cancelled'`,
          day,
        )!;
        const todayBy = new Map(
          all<{ agent_id: number; s: number }>('SELECT agent_id, SUM(amount) s FROM live_collections WHERE date = ? GROUP BY agent_id', day).map(r => [
            r.agent_id,
            r.s,
          ]),
        );
        const active = open.filter(l => l.status === 'active');
        return {
          today: day,
          collected_today: t,
          given_today: given,
          due_today: sum(open, 'due_today'),
          lent: sum(book, 'lent'),
          collected: sum(book, 'collected'),
          interest: sum(book, 'interest'),
          expenses: spent(),
          out: active.reduce((n, l) => n + l.principal - l.principal_back, 0),
          to_collect: sum(active, 'balance'),
          agents: book
            .filter(a => a.active || a.active_loans)
            .map(a => {
              const mine = open.filter(l => l.agent_id === a.id);
              const due = mine.filter(l => l.due_today > 0);
              return {
                id: a.id,
                name: a.name,
                cash: a.cash,
                collected_today: todayBy.get(a.id) || 0,
                due_today: sum(due, 'due_today'),
                visits: due.length,
                visited: due.filter(l => l.paid_today > 0).length,
                behind: sum(mine, 'behind'),
              };
            }),
          behind: active
            .filter(l => l.behind > 0)
            .sort((a, b) => b.behind - a.behind)
            .slice(0, 8),
          backup: backupState(),
          behind_count: active.filter(l => l.behind > 0).length,
        };
      },
    ],

    ['GET', '/api/dashboard', lender, ({ user, query }) => dashboard(user, query)],

    ['GET', '/api/agents', lender, (): AgentsReply => ({ agents: agentBook() })],

    [
      'POST',
      '/api/agents',
      lender,
      async ({ user, body }) => {
        const row = {
          role: 'agent',
          name: C.text(body.name, 'name', 'Name', 80, 2),
          login_id: C.loginId(body.login_id),
          mobile: C.mobile(body.mobile, 'mobile', 'Mobile number'),
          created_at: now(),
        };
        const pass_hash = await A.hashPassword(C.password(body.password));
        if (get('SELECT 1 FROM users WHERE login_id = ?', row.login_id)) bad('This login ID is taken. Choose another.', 'login_id');
        const id = insert('users', { ...row, pass_hash });
        log(user, `Added agent ${row.name}`);
        return { id };
      },
    ],

    [
      'GET',
      '/api/agents/:id',
      lender,
      ({ user, params }): AgentReply => {
        agentOrFail(params.id);
        return {
          agent: agentBook(Number(params.id))[0],
          loans: loans(user, { agentId: Number(params.id), openOnly: true }).filter(l => l.status === 'active'),
          cash: all<CashMove>('SELECT * FROM cash_moves WHERE agent_id = ? ORDER BY date DESC, id DESC LIMIT 60', Number(params.id)),
        };
      },
    ],

    [
      'PUT',
      '/api/agents/:id',
      lender,
      async ({ user, params, body }) => {
        const a = agentOrFail(params.id);
        const row = {
          name: C.text(body.name, 'name', 'Name', 80, 2),
          mobile: C.mobile(body.mobile, 'mobile', 'Mobile number'),
          active: body.active === false ? 0 : 1,
        };
        const pass: Row = body.password ? { pass_hash: await A.hashPassword(C.password(body.password)) } : {};
        update('users', a.id, { ...row, ...pass });
        if (body.password || !row.active) sessions.endAll(a.id);
        if (body.password) log(user, `Set a new password for agent ${row.name}`);
        if (row.active !== a.active) log(user, `${row.active ? 'Switched on' : 'Switched off'} login for agent ${row.name}`);
        return {};
      },
    ],

    [
      'POST',
      '/api/agents/:id/cash',
      lender,
      ({ user, params, body }) => {
        const a = agentOrFail(params.id);
        const kind = body.kind;
        if (kind !== 'given' && kind !== 'returned') return bad('Choose given or received.', 'kind');
        const d = C.date(body.date, 'date', 'Date');
        if (d > M.today()) bad('The date cannot be in the future.', 'date');
        const amount = C.rupees(body.amount, 'amount', 'Amount');
        const note = body.note ? C.text(body.note, 'note', 'Note', 120) : null;
        return tx(() => {
          if (kind === 'returned') needCash(user, a.id, amount, 'You cannot receive more than that.', 'amount');
          insert('cash_moves', { agent_id: a.id, date: d, kind, amount, note, created_at: now() });
          log(user, kind === 'given' ? `Gave ${rs(amount)} cash to ${a.name}` : `Received ${rs(amount)} cash from ${a.name}`);
          return {};
        });
      },
    ],

    [
      'POST',
      '/api/cash/:id/delete',
      lender,
      ({ user, params }) => {
        const m =
          get<CashMove & { name: string }>('SELECT m.*, u.name FROM cash_moves m JOIN users u ON u.id = m.agent_id WHERE m.id = ?', Number(params.id)) ||
          notFound('Entry');
        tx(() => {
          if (m.kind === 'given') needCash(user, m.agent_id, m.amount, 'Removing this entry would take their cash below zero.');
          run('DELETE FROM cash_moves WHERE id = ?', m.id);
          log(user, `Removed cash entry: ${rs(m.amount)} ${m.kind === 'given' ? 'given to' : 'received from'} ${m.name} on ${m.date}`);
        });
        return {};
      },
    ],

    [
      'GET',
      '/api/report',
      lender,
      ({ query }): ReportReply => {
        const r = report(query);
        const total = r.rows.reduce((t, x) => ({ principal: t.principal + x.principal, interest: t.interest + x.interest, amount: t.amount + x.amount }), {
          principal: 0,
          interest: 0,
          amount: 0,
        });
        return { from: r.from, to: r.to, total, count: r.rows.length, rows: r.rows.slice(0, 500) };
      },
    ],

    [
      'GET',
      '/api/report.csv',
      lender,
      ({ query }) => {
        const r = report(query);
        const head = [
          'Date',
          'Agent',
          'Customer ID',
          'Name of borrower',
          'Date of birth',
          'Address',
          'Aadhaar no',
          'PAN',
          'Mobile no',
          'Alternate mobile no',
          'Lent amount received',
          'Interest collected',
          'Total collected',
          'Grand total to date',
          'Balance to collect',
          'Loan type',
        ];
        const lines = r.rows.map(x => [
          x.date,
          x.agent,
          customerId(x.borrower_id),
          x.borrower,
          x.dob,
          x.address,
          'XXXX XXXX ' + x.aadhaar_last4,
          x.pan,
          x.mobile,
          x.alt_mobile,
          amt(x.principal),
          amt(x.interest),
          amt(x.amount),
          amt(x.grand),
          amt(x.balance),
          x.kind === 'monthly' ? 'Monthly interest' : 'Daily',
        ]);
        return { csv: csv([head, ...lines]), name: `collections-${r.from}-to-${r.to}.csv` };
      },
    ],

    ['GET', '/api/expenses', lender, ({ query }) => expenseBook(query)],

    [
      'GET',
      '/api/expenses.csv',
      lender,
      ({ query }) => {
        const b = expenseBook(query);
        return {
          name: `expenses-${b.from}-to-${b.to}.csv`,
          csv: csv([
            ['Date', 'Expense', 'Details', 'Amount'],
            ...b.rows.map(r => [r.date, EXPENSES[r.category], r.note, amt(r.amount)]),
            [],
            ['', 'Total expenses', '', amt(b.total)],
            ['', 'Interest received', '', amt(b.interest)],
            ['', 'Interest left', '', amt(b.interest - b.total)],
          ]),
        };
      },
    ],

    [
      'POST',
      '/api/expenses',
      lender,
      ({ user, body }) =>
        tx(() => {
          const client_id = C.clientId(body.client_id);
          if (get('SELECT 1 FROM expenses WHERE client_id = ?', client_id)) return { repeat: true };
          const category = String(body.category ?? '') as ExpenseKind;
          if (!Object.hasOwn(EXPENSES, category)) bad('Choose the type of expense.', 'category');
          const amount = C.rupees(body.amount, 'amount', 'Amount');
          const d = C.date(body.date, 'date', 'Date paid');
          if (d > M.today()) bad('The date cannot be in the future.', 'date');
          const given = String(body.note ?? '').trim();
          if (!given && category === 'other') bad('Write what this expense was for.', 'note');
          const note = given ? C.text(given, 'note', 'Details', 120) : null;
          insert('expenses', { date: d, category, amount, note, client_id, created_at: now() });
          log(user, `Added expense: ${EXPENSES[category]} ${rs(amount)} on ${d}`);
          return {};
        }),
    ],

    [
      'POST',
      '/api/expenses/:id/delete',
      lender,
      ({ user, params }) =>
        tx(() => {
          const x = get<Expense>('SELECT * FROM expenses WHERE id = ?', Number(params.id)) || notFound('Expense');
          run('DELETE FROM expenses WHERE id = ?', x.id);
          log(user, `Removed expense: ${EXPENSES[x.category]} ${rs(x.amount)} on ${x.date}${x.note ? ` (${x.note})` : ''}`);
          return {};
        }),
    ],

    ['GET', '/api/backups', lender, (): BackupsReply => ({ ...backupState(), weekly: store.backups.list() })],

    [
      'POST',
      '/api/backups/download',
      lender,
      async ({ user, body }) => {
        await provePassword(account(user), body.current);
        const stamp = new Date(Date.now() + 19800000).toISOString().slice(0, 16).replace('T', '-').replace(':', '');
        const name = body.name ? String(body.name) : `sau-din-backup-${stamp}.zip`;
        const zip = body.name ? store.backups.read(name) : await store.backups.makeZip();
        if (!zip) return notFound('Backup');
        // An old weekly file does not protect this week's entries, so it does not stop the reminder.
        if (!body.name || name === store.backups.list()[0]?.name) store.setSetting('backup_downloaded_at', now());
        log(user, `Downloaded backup ${name}`);
        return { zip, name };
      },
    ],

    [
      'GET',
      '/api/settings',
      lender,
      (): SettingsReply => ({
        business: store.setting('business', 'Sau Din'),
        aadhaar_mode: aadhaarMode(),
        receipts: store.setting('receipts', 'ask'),
        full_aadhaar: get<{ n: number }>('SELECT COUNT(*) n FROM borrowers WHERE aadhaar_enc IS NOT NULL')!.n,
        activity: all<SettingsReply['activity'][number]>(
          `SELECT a.at, a.action, u.name FROM activity a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 40`,
        ),
        plans: plans(),
      }),
    ],

    [
      'PUT',
      '/api/settings',
      lender,
      ({ user, body }) => {
        const business = C.text(body.business, 'business', 'Business name', 60, 2);
        const mode = body.aadhaar_mode === 'last4' ? 'last4' : 'full';
        tx(() => {
          store.setSetting('business', business);
          store.setSetting('receipts', body.receipts === 'off' ? 'off' : 'ask');
          if (mode !== aadhaarMode()) {
            store.setSetting('aadhaar_mode', mode);
            if (mode === 'last4') run('UPDATE borrowers SET aadhaar_enc = NULL, aadhaar_hash = NULL');
            log(user, mode === 'last4' ? 'Erased full Aadhaar numbers, now keeping the last 4 digits only' : 'Started storing full Aadhaar numbers');
          }
        });
        return {};
      },
    ],

    ['GET', '/api/plans', both, (): PlansReply => ({ plans: plans() })],
    [
      'POST',
      '/api/plans',
      lender,
      ({ body }) => {
        const p = planFrom(body);
        if (
          get(
            'SELECT 1 FROM plans WHERE kind = ? AND total = ? AND principal = ? AND days = ? AND monthly = ?',
            p.kind,
            p.total,
            p.principal,
            p.days,
            p.monthly,
          )
        )
          bad('This loan is already on the list.', p.kind === 'monthly' ? 'm_principal' : 'total');
        return { id: insert('plans', { ...p }) };
      },
    ],
    [
      'POST',
      '/api/plans/:id/delete',
      lender,
      ({ params }) => {
        run('DELETE FROM plans WHERE id = ?', Number(params.id));
        return {};
      },
    ],

    // ----- borrowers and loans (office and agents) -----

    [
      'GET',
      '/api/borrowers',
      both,
      ({ user, query }): BorrowersReply => {
        const s = String(query.get('q') || '')
          .trim()
          .toLowerCase();
        const agentId = Number(query.get('agent')) || null;
        const byId = +(/^c?\s*0*(\d{1,9})$/.exec(s)?.[1] ?? 0); // C0048, c48 and 48 all find customer 48
        const rows = all<Omit<BorrowerListRow, 'balance' | 'behind'>>(
          `SELECT b.id, b.name, b.mobile, b.address, b.pan, b.aadhaar_last4, u.name AS agent,
          NOT EXISTS (SELECT 1 FROM loans l WHERE l.borrower_id = b.id AND l.status <> 'cancelled') AS can_delete,
          EXISTS (SELECT 1 FROM loans l WHERE l.borrower_id = b.id AND l.status = 'closed') AS paid_up
        FROM borrowers b JOIN users u ON u.id = b.agent_id
        WHERE (?1 IS NULL OR b.agent_id = ?1) AND (?2 = '' OR instr(lower(b.name), ?2) OR instr(b.mobile, ?2)
          OR instr(COALESCE(b.alt_mobile,''), ?2) OR instr(lower(COALESCE(b.pan,'')), ?2) OR b.aadhaar_last4 = ?2 OR instr(lower(b.address), ?2) OR b.id = ?3)
        ORDER BY b.id = ?3 DESC, b.name COLLATE NOCASE LIMIT 300`,
          scope(user) ?? agentId,
          s,
          byId,
        );
        const open = new Map<number, { balance: number; behind: number }>();
        for (const l of loans(user, { agentId }))
          if (l.status === 'active') {
            const o = open.get(l.borrower_id) || { balance: 0, behind: 0 };
            o.balance += l.balance;
            o.behind += l.behind;
            open.set(l.borrower_id, o);
          }
        return { borrowers: rows.map(b => ({ ...b, ...(open.get(b.id) || { balance: 0, behind: 0 }) })) };
      },
    ],

    [
      'GET',
      '/api/borrowers/:id',
      both,
      ({ user, params }): BorrowerReply => {
        const b = borrower(user, params.id);
        const list = loans(user, { borrowerId: b.id })
          .sort((x, y) => y.id - x.id)
          .map((l): LoanWithEntries => ({
            ...l,
            entries: all<Entry>(
              `SELECT c.id, c.date, c.amount, c.principal, c.interest, c.voided_at, c.void_reason, c.office_cash, u.name AS by
          FROM collections c JOIN users u ON u.id = c.recorded_by WHERE c.loan_id = ? ORDER BY c.date, c.id`,
              l.id,
            ),
          }));
        return { borrower: b, loans: list };
      },
    ],

    [
      'PUT',
      '/api/borrowers/:id',
      both,
      ({ user, params, body }) => {
        const b = borrower(user, params.id);
        const row = kyc(user, body, b);
        if (user.role === 'lender' && body.agent_id) row.agent_id = agentOrFail(body.agent_id).id;
        update('borrowers', b.id, row);
        log(
          user,
          `Changed details of borrower ${row.name} (${customerId(b.id)})` +
            (row.agent_id && row.agent_id !== b.agent_id ? ' and moved them to another agent' : ''),
        );
        return {};
      },
    ],

    [
      'POST',
      '/api/borrowers/:id/delete',
      lender,
      ({ user, params }) =>
        tx(() => {
          const b = get<Pick<BorrowerRow, 'id' | 'name'>>('SELECT id, name FROM borrowers WHERE id = ?', Number(params.id)) || notFound('Borrower');
          if (get("SELECT 1 FROM loans WHERE borrower_id = ? AND status <> 'cancelled'", b.id)) {
            bad('This borrower has loan records, so they cannot be deleted. If the loan was a mistake, cancel its collection entries and then the loan first.');
          }
          run('DELETE FROM collections WHERE loan_id IN (SELECT id FROM loans WHERE borrower_id = ?)', b.id);
          run('DELETE FROM loans WHERE borrower_id = ?', b.id);
          run('DELETE FROM borrowers WHERE id = ?', b.id);
          store.setSetting('borrower_id_floor', String(Math.max(b.id, +store.setting('borrower_id_floor', '0'))));
          log(user, `Deleted borrower ${b.name} (${customerId(b.id)})`);
          return {};
        }),
    ],

    [
      'POST',
      '/api/loans/:id/cash-by',
      lender,
      ({ user, params, body }) => {
        const l = loan(user, params.id);
        return tx(() => {
          if (body.office !== true && l.office_cash && l.status !== 'cancelled')
            needCash(user, l.given_by, l.principal, 'They cannot have paid out this loan.');
          run('UPDATE loans SET office_cash = ? WHERE id = ?', body.office === true ? 1 : 0, l.id);
          log(
            user,
            `Marked the ${rs(l.principal)} loan of ${l.borrower} (${customerId(l.borrower_id)}) as paid out by ${body.office === true ? 'the office' : 'the agent'}`,
          );
          return {};
        });
      },
    ],

    [
      'POST',
      '/api/borrowers/:id/aadhaar',
      lender,
      ({ user, params }) => {
        const b =
          get<Pick<BorrowerRow, 'name' | 'aadhaar_enc'>>('SELECT name, aadhaar_enc FROM borrowers WHERE id = ?', Number(params.id)) || notFound('Borrower');
        if (!b.aadhaar_enc) return bad('Only the last 4 digits are kept for this borrower.');
        log(user, `Viewed the full Aadhaar number of ${b.name} (${customerId(Number(params.id))})`);
        return { aadhaar: store.unseal(b.aadhaar_enc) };
      },
    ],

    [
      'POST',
      '/api/loans',
      both,
      ({ user, body }) => {
        const client_id = C.clientId(body.client_id);
        const t = M.today();
        return tx((): NewLoanReply => {
          const again = get<Pick<LoanRow, 'id' | 'borrower_id'>>('SELECT id, borrower_id FROM loans WHERE client_id = ?', client_id);
          if (again) {
            borrower(user, again.borrower_id);
            return { borrower_id: again.borrower_id };
          }

          const plan = terms(body);
          const start = C.date(body.start_date, 'start_date', 'Date given');
          if (start > t) bad('The date given cannot be in the future.', 'start_date');
          if (user.role === 'agent' && start < M.addDays(t, -7)) bad('You can go back 7 days at most. Ask the office to enter older loans.', 'start_date');

          let b: Pick<Borrower, 'id' | 'agent_id'>;
          if (body.borrower_id) b = borrower(user, body.borrower_id);
          else {
            const agent_id = user.role === 'agent' ? user.id : agentOrFail(body.agent_id || bad('Choose the agent.', 'agent_id')).id;
            const details = (body.borrower || {}) as Body;
            const row = kyc(user, details);
            if (details.consent !== true) bad('Ask the borrower for permission to keep their ID details, then tick this box.', 'consent');
            // A deleted borrower's Customer ID is never given to someone else.
            const next = Math.max(get<{ m: number }>('SELECT COALESCE(MAX(id), 0) m FROM borrowers')!.m, +store.setting('borrower_id_floor', '0')) + 1;
            const id = insert('borrowers', { id: next, ...row, agent_id, aadhaar_consent_at: now(), created_at: now() });
            b = { id, agent_id };
          }
          // When the agent pays out the loan, it comes from the cash they hold.
          const office_cash = user.role === 'lender' && body.cash_by !== 'agent' ? 1 : 0;
          if (!office_cash)
            needCash(
              user,
              b.agent_id,
              plan.principal,
              user.role === 'agent' ? 'Ask the office for cash before giving this loan.' : 'Give them cash first, or choose the office.',
            );
          insert('loans', {
            borrower_id: b.id,
            given_by: b.agent_id,
            kind: plan.kind,
            monthly: plan.monthly,
            total: plan.total,
            principal: plan.principal,
            interest: plan.total - plan.principal,
            daily: plan.kind === 'daily' ? plan.total / plan.days : 0,
            days: plan.days,
            start_date: start,
            client_id,
            created_at: now(),
            office_cash,
          });
          return { borrower_id: b.id };
        });
      },
    ],

    [
      'POST',
      '/api/loans/:id/cancel',
      lender,
      ({ user, params }) =>
        tx(() => {
          const l = loan(user, params.id);
          if (l.paid > 0) bad('This loan already has collections. Cancel those entries first.');
          run("UPDATE loans SET status = 'cancelled' WHERE id = ?", l.id);
          log(user, `Cancelled the ${rs(l.total)} loan of ${l.borrower} (${customerId(l.borrower_id)})`);
          return {};
        }),
    ],

    [
      'POST',
      '/api/collections',
      both,
      ({ user, body }) => {
        const client_id = C.clientId(body.client_id);
        return tx(() => {
          // The phone may send the same entry twice after a dropped signal. Count it once.
          const again = get<{ loan_id: number; recorded_by: number }>('SELECT loan_id, recorded_by FROM collections WHERE client_id = ?', client_id);
          if (again) {
            if (again.recorded_by !== user.id) bad('Please reload the app and try again.');
            return { repeat: true };
          }
          const l = loan(user, body.loan_id);
          const amount = C.rupees(body.amount, 'amount', 'Amount');
          const d = C.date(body.date, 'date', 'Collection date');
          const t = M.today();
          if (l.status === 'cancelled') bad('This loan was cancelled by the office.');
          if (d > t) bad('The collection date cannot be in the future.', 'date');
          const monthly = l.kind === 'monthly';
          if (monthly ? d < l.start_date : d <= l.start_date)
            bad(monthly ? 'This date is before the loan was given.' : 'Collection starts the day after the money is given.', 'date');
          if (user.role === 'agent' && d < M.addDays(t, -7)) bad('You can go back 7 days at most. Ask the office to enter older collections.', 'date');
          if (monthly) {
            if (l.status === 'closed') bad('This loan is already fully paid.', 'amount');
            if (body.close === true) {
              const later = get<{ d: string | null }>('SELECT MAX(date) d FROM live_collections WHERE loan_id = ?', l.id)!.d;
              if (later && later > d) bad('There is a later collection on this loan. Choose that date or a newer one.', 'date');
              const interest = M.closingInterest(l, d),
                full = l.principal + interest;
              if (amount > full) bad(`${rs(full)} closes this loan: ${rs(l.principal)} loan and ${rs(interest)} interest.`, 'amount');
              if (amount < l.principal || (amount < full && user.role === 'agent'))
                bad(
                  `${rs(full)} is needed to close this loan: ${rs(l.principal)} loan and ${rs(interest)} interest.` +
                    (user.role === 'agent' ? ' Only the office can accept less interest.' : ''),
                  'amount',
                );
              if (amount < full)
                log(user, `Closed the ${rs(l.principal)} monthly loan of ${l.borrower} (${customerId(l.borrower_id)}) with ${rs(full - amount)} less interest`);
            } else if (amount > (M.monthsBegun(l.start_date, d) + 3) * l.monthly - l.interest_got) {
              bad('This is more than 3 months of interest in advance. To take back the whole loan, choose “Full loan and interest”.', 'amount');
            }
          } else if (amount > l.total - l.paid)
            bad(l.total === l.paid ? 'This loan is already fully paid.' : `Only ${rs(l.total - l.paid)} is left to pay on this loan.`, 'amount');
          const office_cash = user.role === 'lender' && body.cash_by !== 'agent' ? 1 : 0;
          insert('collections', {
            office_cash,
            closes: monthly && body.close === true ? 1 : 0,
            loan_id: l.id,
            agent_id: l.agent_id,
            client_id,
            date: d,
            amount,
            recorded_by: user.id,
            recorded_at: now(),
          });
          settle(l.id);
          return {};
        });
      },
    ],

    [
      'POST',
      '/api/collections/:id/void',
      lender,
      ({ user, params, body }) =>
        tx(() => {
          const c =
            get<Received & { id: number; loan_id: number; date: string }>('SELECT * FROM live_collections WHERE id = ?', Number(params.id)) ||
            notFound('Entry');
          const l = loan(user, c.loan_id);
          const reason = C.text(body.reason, 'reason', 'Reason', 120, 3);
          run('UPDATE collections SET voided_at = ?, void_reason = ?, principal = 0, interest = 0 WHERE id = ?', now(), reason, c.id);
          settle(l.id);
          log(user, `Cancelled ${rs(c.amount)} collected from ${l.borrower} (${customerId(l.borrower_id)}) on ${c.date}: ${reason}`);
          return {};
        }),
    ],

    // ----- agent's phone -----

    ['GET', '/api/today', agent, ({ user }): TodayReply => ({ today: M.today(), loans: loans(user, { openOnly: true }) })],

    [
      'GET',
      '/api/my-record',
      agent,
      ({ user }): MyRecordReply => ({
        book: agentBook(user.id)[0],
        days: all<RecordDay>(
          `SELECT date, SUM(principal) principal, SUM(interest) interest, SUM(amount) amount, SUM(lent) lent, SUM(n) n FROM (
          SELECT date, principal, interest, amount, 0 lent, 1 n FROM live_collections WHERE agent_id = ?1
          UNION ALL SELECT start_date, 0, 0, 0, principal, 0 FROM loans WHERE given_by = ?1 AND status <> 'cancelled')
        GROUP BY date ORDER BY date DESC LIMIT 120`,
          user.id,
        ),
      }),
    ],
  ];

  const plans = () => all<Plan>('SELECT * FROM plans ORDER BY kind, total, principal');

  const spent = () => get<{ s: number }>('SELECT COALESCE(SUM(amount), 0) s FROM expenses')!.s;

  // Expenses are paid out of interest, so both are read for the same dates.
  function expenseBook(query: URLSearchParams): ExpensesReply {
    const t = M.today();
    const from = C.date(query.get('from') || t.slice(0, 8) + '01', 'from', 'From date');
    const to = C.date(query.get('to') || t, 'to', 'To date');
    if (from > to) bad('The From date must be before the To date.', 'from');
    const rows = all<Expense>('SELECT id, date, category, amount, note FROM expenses WHERE date BETWEEN ? AND ? ORDER BY date DESC, id DESC', from, to);
    const by: Record<ExpenseKind, number> = { emi: 0, rent: 0, salary: 0, other: 0 };
    for (const r of rows) by[r.category] += r.amount;
    const interestAll = get<{ s: number }>('SELECT COALESCE(SUM(interest), 0) s FROM live_collections')!.s;
    return {
      from,
      to,
      rows,
      by,
      total: rows.reduce((n, r) => n + r.amount, 0),
      interest: get<{ s: number }>('SELECT COALESCE(SUM(interest), 0) s FROM live_collections WHERE date BETWEEN ? AND ?', from, to)!.s,
      all: { interest: interestAll, expenses: spent() },
    };
  }

  function report(query: URLSearchParams) {
    const t = M.today();
    const from = C.date(query.get('from') || t, 'from', 'From date');
    const to = C.date(query.get('to') || t, 'to', 'To date');
    if (from > to) bad('The From date must be before the To date.', 'from');
    const rows = all<ReportRow>(
      `SELECT c.id, c.date, c.principal, c.interest, c.amount, c.grand, l.kind, CASE l.kind WHEN 'daily' THEN l.total - c.grand ELSE l.principal - c.back END AS balance, u.name AS agent,
        b.id AS borrower_id, b.name AS borrower, b.dob, b.address, b.aadhaar_last4, b.pan, b.mobile, b.alt_mobile
      FROM (SELECT *, SUM(amount) OVER (PARTITION BY loan_id ORDER BY date, id) AS grand,
        SUM(principal) OVER (PARTITION BY loan_id ORDER BY date, id) AS back FROM live_collections) c
      JOIN loans l ON l.id = c.loan_id JOIN borrowers b ON b.id = l.borrower_id JOIN users u ON u.id = c.agent_id
      WHERE c.date BETWEEN ?1 AND ?2 AND (?3 IS NULL OR c.agent_id = ?3)
      ORDER BY c.date DESC, u.name COLLATE NOCASE, b.name COLLATE NOCASE, c.id`,
      from,
      to,
      Number(query.get('agent')) || null,
    );
    return { from, to, rows };
  }

  // The dates a chart is drawn over: each day, then each week, month or year as the time gets longer.
  function periods(from: string, to: string) {
    const days = M.daysBetween(from, to) + 1;
    const step: Step = days <= 31 ? 'day' : days <= 190 ? 'week' : days <= 1100 ? 'month' : 'year';
    const next = (d: string) =>
      step === 'day'
        ? M.addDays(d, 1)
        : step === 'week'
          ? M.addDays(d, 7)
          : step === 'month'
            ? M.addMonths(d.slice(0, 8) + '01', 1)
            : `${+d.slice(0, 4) + 1}-01-01`;
    const list: Period[] = [];
    for (let d = from; d <= to; d = next(d)) {
      const end = M.addDays(next(d), -1);
      list.push({ from: d, to: end < to ? end : to, lent: 0, collected: 0, principal: 0, interest: 0, out: 0 });
    }
    return { step, list };
  }

  // Everything here comes from one list of loans, so the cards, charts and tables always agree.
  // A loan counts under the agent who looks after its borrower now.
  function dashboard(user: User, query: URLSearchParams): DashboardReply {
    const today = M.today();
    const first = get<{ d: string | null }>("SELECT MIN(start_date) d FROM loans WHERE status <> 'cancelled'")!.d || today;
    const to = C.date(query.get('to') || today, 'to', 'To date');
    if (to > today) bad('The To date cannot be in the future.', 'to');
    const from = query.get('from') === 'all' ? (first < to ? first : to) : C.date(query.get('from') || M.addDays(to, -89), 'from', 'From date');
    if (from > to) bad('The From date must be before the To date.', 'from');
    const kind = query.get('kind') || '',
      state = query.get('state') || '';
    if (!['', 'daily', 'monthly'].includes(kind)) bad('Choose the loan type.', 'kind');
    if (!['', 'ontime', 'behind', 'paid'].includes(state)) bad('Choose which loans to show.', 'state');

    const picked = loans(user, { agentId: Number(query.get('agent')) || null })
      .filter(l => l.status !== 'cancelled' && (!kind || l.kind === kind))
      .map(l => ({
        ...l,
        state: (l.status === 'closed' ? 'paid' : l.behind > 0 ? 'behind' : 'ontime') as LoanState,
        out: l.status === 'active' ? l.principal - l.principal_back : 0,
      }))
      .filter(l => !state || l.state === state);
    const ids = JSON.stringify(picked.map(l => l.id));
    const got = (a: string, b: string) =>
      all<{ loan_id: number; collected: number } & Split>(
        `SELECT loan_id, SUM(amount) collected, SUM(principal) principal, SUM(interest) interest FROM live_collections
      WHERE date BETWEEN ? AND ? AND loan_id IN (SELECT value FROM json_each(?)) GROUP BY loan_id`,
        a,
        b,
        ids,
      );
    const during = (a: string, b: string, rows = got(a, b)): DashboardTotals => {
      const given = picked.filter(l => l.start_date >= a && l.start_date <= b);
      return {
        lent: sum(given, 'principal'),
        loans: given.length,
        collected: sum(rows, 'collected'),
        principal: sum(rows, 'principal'),
        interest: sum(rows, 'interest'),
      };
    };
    const inDates = got(from, to),
      byLoan = new Map(inDates.map(r => [r.loan_id, r]));

    // The same number of days just before, but only when the records go back that far.
    const length = M.daysBetween(from, to) + 1,
      beforeFrom = M.addDays(from, -length);
    const before = beforeFrom >= first ? during(beforeFrom, M.addDays(from, -1)) : null;

    const { step, list } = periods(from, to);
    const at = (d: string) => list.findIndex(p => d <= p.to);
    let out = 0; // lent money already out when the dates begin
    const change = list.map(() => 0);
    const move = (d: string, amount: number) => {
      if (d < from) out += amount;
      else if (d <= to) change[at(d)] += amount;
    };
    for (const l of picked) {
      move(l.start_date, l.principal);
      if (l.start_date >= from && l.start_date <= to) list[at(l.start_date)].lent += l.principal;
    }
    for (const r of all<{ date: string; collected: number } & Split>(
      `SELECT date, SUM(amount) collected, SUM(principal) principal, SUM(interest) interest FROM live_collections
        WHERE date <= ? AND loan_id IN (SELECT value FROM json_each(?)) GROUP BY date`,
      to,
      ids,
    )) {
      move(r.date, -r.principal);
      if (r.date >= from) for (const k of ['collected', 'principal', 'interest'] as const) list[at(r.date)][k] += r[k];
    }
    list.forEach((p, i) => {
      p.out = out += change[i];
    });

    const agents = new Map<number, DashboardAgent>();
    for (const l of picked) {
      const a = agents.get(l.agent_id) || { id: l.agent_id, name: l.agent, running: 0, lent: 0, collected: 0, interest: 0, out: 0, behind: 0 };
      const c = byLoan.get(l.id);
      if (l.status === 'active') a.running++;
      if (l.start_date >= from && l.start_date <= to) a.lent += l.principal;
      a.collected += c?.collected || 0;
      a.interest += c?.interest || 0;
      a.out += l.out;
      a.behind += l.behind;
      agents.set(l.agent_id, a);
    }
    const open = picked.filter(l => l.status === 'active'),
      late = open.filter(l => l.state === 'behind');
    return {
      today,
      from,
      to,
      step,
      series: list,
      period: during(from, to, inDates),
      before,
      now: {
        loans: picked.length,
        running: open.length,
        lent: sum(picked, 'principal'),
        back: sum(picked, 'principal_back'),
        interest: sum(picked, 'interest_got'),
        out: sum(open, 'out'),
        out_behind: sum(late, 'out'),
        to_collect: sum(open, 'balance'),
        behind: sum(late, 'behind'),
        behind_count: late.length,
      },
      agents: [...agents.values()],
      loans: picked.map(l => ({
        id: l.id,
        borrower_id: l.borrower_id,
        borrower: l.borrower,
        agent: l.agent,
        kind: l.kind,
        state: l.state,
        start_date: l.start_date,
        principal: l.principal,
        paid: l.paid,
        interest: l.interest_got,
        out: l.out,
        behind: l.behind,
      })),
    };
  }

  const compiled = routes.map(([method, pattern, roles, handler]) => ({
    method,
    roles,
    handler,
    keys: [...pattern.matchAll(/:(\w+)/g)].map(m => m[1]!),
    re: new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, '(\\d+)') + '$'),
  }));

  return async function handle({ method, path, query, body, token, source }: Call): Promise<Reply> {
    let pathKnown = false;
    for (const r of compiled) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathKnown = true;
      if (r.method !== method) continue;
      const user = sessions.find(token);
      if (r.roles && !user) throw new Problem(401, 'Please log in.');
      if (r.roles && user && !r.roles.includes(user.role)) throw new Problem(403, 'Your login cannot open this.');
      const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
      // Only the `anyone` routes run without a login, and /api/me is the only one of them that reads the user.
      return r.handler({ user: user as User, body: body || {}, query, params, token, source });
    }
    throw new Problem(pathKnown ? 405 : 404, 'Not found.');
  };
}
