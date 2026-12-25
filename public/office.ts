// The lender's side.
import type {
  AgentReply,
  AgentsReply,
  AgentTotals,
  AgentBook,
  BackupsReply,
  ExpenseKind,
  ExpensesReply,
  ReportReply,
  SettingsReply,
  SummaryReply,
} from '../lib/types.ts';
import {
  $,
  near,
  html,
  rs,
  dmy,
  dm,
  longDay,
  todayIST,
  addDays,
  addMonths,
  plural,
  customerId,
  newId,
  api,
  ApiError,
  field,
  onSubmit,
  sheet,
  toast,
  needRupees,
  download,
  go,
  session,
  credit,
  type Me,
  type Page,
} from './ui.js';
import { dashboardPage } from './dashboard.js';
import { borrowerPage, borrowerList, editBorrower, newLoan, dailyTerms, monthlyTerms, readTerms, passwordSheet, logOut } from './shared.js';

export const frame = (me: Me) => html`<div class="office">
  <nav class="spine" aria-label="Main"><p class="brand">${me.business}</p>
    <a href="#/">Today</a><a href="#/dashboard">Dashboard</a><a href="#/agents">Agents</a><a href="#/borrowers">Borrowers</a><a href="#/loans/new">New loan</a><a href="#/report">Daily report</a><a href="#/expenses">Expenses</a><a href="#/backup">Backup</a><a href="#/settings">Settings</a></nav>
  <div class="sheet-side"><main id="main"></main>${credit}</div></div>`;

const bar = (got: number, due: number) =>
  html`<span class="bar" role="img" aria-label="${due ? Math.round((got / due) * 100) : 0}% collected"><i style="width:${due ? Math.min(100, (got / due) * 100) : got ? 100 : 0}%"></i></span>`;
const fact = (label: string, value: unknown, note?: string) => html`<div><dt>${label}</dt><dd>${value}${note ? html`<small>${note}</small>` : ''}</dd></div>`;

async function home() {
  const s = await api<SummaryReply>('GET', '/summary');
  if (!s.agents.length)
    return {
      body: html`<div class="empty"><h1>Add your first agent</h1><p>Each agent gets a login ID and password for their own phone. They see only their own borrowers.</p><div class="actions"><a class="btn main" href="#/agents">Go to agents</a></div></div>`,
    };
  const c = s.collected_today;
  return {
    body: html`
      <header class="page"><h1>${longDay(s.today)}</h1><div class="actions"><button class="btn" id="refresh">Refresh</button></div></header>
      ${
        s.backup.problem
          ? html`<p class="warn"><b>The automatic backup failed.</b> ${s.backup.problem} <a href="#/backup">Open Backup</a></p>`
          : s.backup.overdue
            ? html`<p class="warn">${s.backup.last_download ? `You last downloaded a backup on ${dmy(istDay(s.backup.last_download))}.` : 'You have not downloaded a backup yet.'} <a href="#/backup">Download this week’s backup</a></p>`
            : ''
      }
      <section class="today">
        <p class="headline"><b>${rs(c.amount)}</b> collected of ${rs(s.due_today)} due today</p>
        ${bar(c.amount, s.due_today)}
        <p class="under">${rs(c.principal)} lent amount received and ${rs(c.interest)} interest.
          ${s.given_today.n ? `${plural(s.given_today.n, 'new loan')} given today, ${rs(s.given_today.amount)} in cash.` : 'No new loans given today.'}</p>
      </section>
      <section><h2>Agents today</h2><div class="scroll"><table class="agents-today">
        <thead><tr><th>Agent</th><th class="wide">Collected</th><th class="r">Due</th><th class="r">Visits done</th><th class="r">Behind</th><th class="r">Cash with agent</th></tr></thead>
        <tbody>${s.agents.map(
          a => html`<tr><td><a href="#/agents/${a.id}">${a.name}</a></td>
          <td class="wide"><span class="withbar">${bar(a.collected_today, a.due_today)}<b>${rs(a.collected_today)}</b></span></td>
          <td class="r">${rs(a.due_today)}</td><td class="r">${a.visited} of ${a.visits}</td>
          <td class="r">${a.behind ? html`<span class="late">${rs(a.behind)}</span>` : 'None'}</td><td class="r">${rs(a.cash)}</td></tr>`,
        )}</tbody></table></div></section>
      <div class="two">
        <section><h2>Furthest behind</h2>
          ${
            s.behind.length
              ? html`<ul class="rows">${s.behind.map(l => html`<li><a href="#/borrowers/${l.borrower_id}"><span><b>${l.borrower}</b><small>${customerId(l.borrower_id)}, ${l.agent}, ${l.kind === 'monthly' ? `monthly interest due since ${dm(l.next_due!)}` : l.term_over ? `ended ${dm(l.ends_on!)}` : `day ${l.day_no} of ${l.days}`}</small></span><span class="late">${rs(l.behind)}</span></a></li>`)}</ul>
            ${s.behind_count > s.behind.length ? html`<p class="quiet">${s.behind_count} borrowers are behind in all.</p>` : ''}`
              : html`<p class="quiet">Nobody is behind.</p>`
          }</section>
        <section><h2>The whole book</h2><dl class="facts book">
          ${fact('Cash lent so far', rs(s.lent))}${fact('Total collected', rs(s.collected), 'lent amount and interest')}
          ${fact('Interest earned', rs(s.interest))}${fact('Expenses paid', html`<a href="#/expenses">${rs(s.expenses)}</a>`)}
          ${fact('Interest left after expenses', rs(s.interest - s.expenses))}${fact('Lent money still out', rs(s.out))}
          ${fact('Left to collect', rs(s.to_collect), 'with interest')}</dl></section>
      </div>`,
    mount: (el: HTMLElement) => {
      $('#refresh', el).onclick = () => go('#/');
    },
  };
}

const agentFields = (a: Partial<AgentTotals> = {}, editing = false) => html`
  ${field({ name: 'name', label: 'Name', value: a.name, autocomplete: 'off' })}
  ${field({ name: 'mobile', label: 'Mobile number', type: 'tel', inputmode: 'numeric', value: a.mobile, autocomplete: 'off' })}
  ${editing ? '' : field({ name: 'login_id', label: 'Login ID', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', hint: 'Letters and numbers, no spaces. For example ravi.' })}
  ${field({ name: 'password', label: editing ? 'New password' : 'Password', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', hint: editing ? 'Leave empty to keep the old one. A new one logs them out everywhere.' : 'At least 8 characters. Tell it to the agent yourself.' })}
  ${editing ? html`<label class="tick"><input type="checkbox" name="active" ${a.active ? 'checked' : ''}><span>This agent can log in</span></label>` : ''}`;

async function agentsPage() {
  const { agents } = await api<AgentsReply>('GET', '/agents');
  type Sum = Exclude<{ [K in keyof AgentBook]: AgentBook[K] extends number ? K : never }[keyof AgentBook], undefined>;
  const sum = (k: Sum) => agents.reduce((n, a) => n + a[k], 0);
  return {
    body: html`<header class="page"><h1>Agents</h1><div class="actions"><button class="btn main" id="add">Add agent</button></div></header>
      ${
        agents.length
          ? html`<div class="scroll"><table><thead><tr><th>Agent</th><th class="r">Running loans</th><th class="r">Cash lent</th><th class="r">Lent amount received</th><th class="r">Interest collected</th><th class="r">Total collected</th><th class="r">Left to collect</th><th class="r">Cash with agent</th></tr></thead>
        <tbody>${agents.map(a => html`<tr><td><a href="#/agents/${a.id}">${a.name}</a><small>${a.login_id}${a.active ? '' : ', login off'}</small></td><td class="r">${a.active_loans}</td><td class="r">${rs(a.lent)}</td><td class="r">${rs(a.principal_back)}</td><td class="r">${rs(a.interest)}</td><td class="r"><b>${rs(a.collected)}</b></td><td class="r">${rs(a.to_collect)}</td><td class="r">${rs(a.cash)}</td></tr>`)}</tbody>
        <tfoot><tr><th>All agents</th><td class="r">${sum('active_loans')}</td><td class="r">${rs(sum('lent'))}</td><td class="r">${rs(sum('principal_back'))}</td><td class="r">${rs(sum('interest'))}</td><td class="r">${rs(sum('collected'))}</td><td class="r">${rs(sum('to_collect'))}</td><td class="r">${rs(sum('cash'))}</td></tr></tfoot></table></div>`
          : html`<p class="quiet">No agents yet. Add one, then give them their login ID and password.</p>`
      }`,
    mount: (el: HTMLElement) => {
      $('#add', el).onclick = async () => {
        const r = await sheet({ title: 'Add agent', action: 'Add agent', body: agentFields(), run: v => api<{ id: number }>('POST', '/agents', v) });
        if (r && r !== true) {
          go('#/agents/' + r.id);
          toast('Agent added. They can log in now.');
        }
      };
    },
  };
}

async function agentPage(id: string) {
  const { agent: a, loans, cash } = await api<AgentReply>('GET', '/agents/' + id);
  return {
    body: html`<header class="page"><h1>${a.name}</h1><div class="actions">
        <button class="btn" data-cash="given">Give cash</button><button class="btn" data-cash="returned">Receive cash</button>
        <a class="btn" href="#/loans/new?agent=${a.id}">New loan</a><button class="btn" id="edit">Edit or reset password</button></div></header>
      ${a.active ? '' : html`<p class="warn">This agent’s login is switched off.</p>`}
      <dl class="facts">
        ${fact('Login ID', a.login_id)}${fact('Mobile', html`<a href="tel:+91${a.mobile}">${a.mobile}</a>`)}
        ${fact('Cash lent', rs(a.lent))}${fact('Lent amount received', rs(a.principal_back))}${fact('Interest collected', rs(a.interest))}
        ${fact('Total collected', rs(a.collected))}${fact('Left to collect', rs(a.to_collect))}${fact('Interest with agent', rs(a.interest_held))}
      </dl>
      <section class="cashbox"><h2>Cash with ${a.name}: ${rs(a.cash)}</h2>
        <p>${rs(a.cash_given)} given by you + ${rs(a.interest_by_agent)} interest collected by the agent − ${rs(a.lent_by_agent)} lent out by the agent − ${rs(a.cash_returned)} received by you. The lent amount the agent collects counts as yours straight away. Use Receive cash when the agent hands over the interest. Cash you receive pays off the interest with the agent first.</p>
        ${a.lent > a.lent_by_agent || a.collected > a.collected_by_agent ? html`<p class="quiet">Not counted, because the office handled this cash itself: ${rs(a.lent - a.lent_by_agent)} lent and ${rs(a.collected - a.collected_by_agent)} collected.</p>` : ''}
        ${a.cash < 0 ? html`<p class="warn">This is below zero. Either cash you gave this agent is not entered yet (use Give cash), or the office paid a loan itself. For that, open the borrower and change “Cash given by” to the office.</p>` : ''}
        ${
          cash.length
            ? html`<details><summary>Cash given and received</summary><div class="scroll"><table><thead><tr><th>Date</th><th>Entry</th><th>Note</th><th class="r">Amount</th><th><span class="sr">Remove</span></th></tr></thead><tbody>
          ${cash.map(m => html`<tr><td>${dmy(m.date)}</td><td>${m.kind === 'given' ? 'Given to agent' : 'Received from agent'}</td><td>${m.note || ''}</td><td class="r">${rs(m.amount)}</td><td class="r"><button class="link" data-del="${m.id}" data-what="${rs(m.amount)} on ${dmy(m.date)}">Remove</button></td></tr>`)}</tbody></table></div></details>`
            : ''
        }</section>
      <section><h2>Running loans</h2>${
        loans.length
          ? html`<div class="scroll"><table><thead><tr><th>Customer ID</th><th>Borrower</th><th>Day</th><th class="r">Loan</th><th class="r">Pays</th><th class="r">Today</th><th class="r">Collected</th><th class="r">Left to pay</th><th class="r">Behind</th></tr></thead>
        <tbody>${loans.map(l => html`<tr><td class="nowrap">${customerId(l.borrower_id)}</td><td><a href="#/borrowers/${l.borrower_id}">${l.borrower}</a></td><td class="nowrap">${l.kind === 'monthly' ? 'Monthly' : l.term_over ? 'Ended' : `${l.day_no} of ${l.days}`}</td><td class="r">${rs(l.total)}</td><td class="r">${l.kind === 'monthly' ? `${rs(l.monthly)} a month` : `${rs(l.daily)} a day`}</td><td class="r">${l.paid_today ? html`<span class="stamp">${rs(l.paid_today)}</span>` : ''}</td><td class="r">${rs(l.paid)}</td><td class="r">${rs(l.balance)}</td><td class="r">${l.behind ? html`<span class="late">${rs(l.behind)}</span>` : ''}</td></tr>`)}</tbody></table></div>`
          : html`<p class="quiet">No running loans.</p>`
      }</section>`,
    mount: (el: HTMLElement) => {
      const again = () => go(location.hash);
      $('#edit', el).onclick = async () => {
        if (
          await sheet({
            title: `Edit ${a.name}`,
            action: 'Save changes',
            body: agentFields(a, true),
            run: v => api('PUT', '/agents/' + id, { ...v, active: v.active === 'on' }),
          })
        ) {
          again();
          toast('Changes saved.');
        }
      };
      el.onclick = async e => {
        const t = near(e, '[data-cash],[data-del]');
        if (!t) return;
        if (t.dataset.del) {
          if (
            await sheet({
              title: 'Remove this entry?',
              danger: true,
              action: 'Remove entry',
              body: html`<p>${t.dataset.what} will be removed from ${a.name}’s cash record.</p>`,
              run: () => api('POST', `/cash/${t.dataset.del}/delete`),
            })
          ) {
            again();
            toast('Entry removed.');
          }
          return;
        }
        const kind = t.dataset.cash,
          give = kind === 'given';
        if (
          await sheet({
            title: give ? `Give cash to ${a.name}` : `Receive cash from ${a.name}`,
            action: give ? 'Save cash given' : 'Save cash received',
            body: html`${field({ name: 'amount', label: 'Amount', prefix: '₹', inputmode: 'numeric', autocomplete: 'off', class: 'big' })}
            ${field({ name: 'date', label: 'Date', type: 'date', value: todayIST(), max: todayIST() })}${field({ name: 'note', label: 'Note (optional)' })}`,
            run: v => api('POST', `/agents/${id}/cash`, { ...v, kind, amount: needRupees(v.amount) }),
          })
        ) {
          again();
          toast(give ? 'Cash given is saved.' : 'Cash received is saved.');
        }
      };
    },
  };
}

async function reportPage(query: URLSearchParams) {
  const t = todayIST(),
    from = query.get('from') || t,
    to = query.get('to') || t,
    agent = query.get('agent') || '';
  const qs = new URLSearchParams({ from, to, agent });
  const [{ agents }, r] = await Promise.all([api<AgentsReply>('GET', '/agents'), api<ReportReply>('GET', '/report?' + qs)]);
  const span = from === to ? dmy(from) : `${dmy(from)} to ${dmy(to)}`;
  const link = (f: string, u: string, w: string) => html`<a class="pick" href="#/report?${new URLSearchParams({ from: f, to: u, agent })}">${w}</a>`;
  return {
    body: html`<header class="page"><h1>Daily report</h1><div class="actions">
        <a class="btn" href="/api/report.csv?${qs}" download>Download for Excel</a><button class="btn" id="print">Print</button></div></header>
      <form class="filter"><div class="grid">
        ${field({ name: 'from', label: 'From', type: 'date', value: from, max: t })}${field({ name: 'to', label: 'To', type: 'date', value: to, max: t })}
        ${field({ name: 'agent', label: 'Agent', value: agent, options: [['', 'All agents'], ...agents.map(a => [a.id, a.name])] })}
        <div class="actions"><button class="btn main">Show report</button></div></div>
        <div class="picks">${link(t, t, 'Today')}${link(addDays(t, -1), addDays(t, -1), 'Yesterday')}${link(addDays(t, -6), t, 'Last 7 days')}${link(t.slice(0, 8) + '01', t, 'This month')}</div></form>
      <p class="headline small"><b>${rs(r.total.amount)}</b> collected, ${span}</p>
      ${
        r.count
          ? html`<div class="scroll"><table class="report"><thead><tr><th>Date</th><th>Customer ID</th><th>Borrower</th><th>Mobile</th><th>Agent</th><th class="r">Lent amount received</th><th class="r">Interest collected</th><th class="r">Total collected</th><th class="r">Grand total</th></tr></thead>
        <tbody>${r.rows.map(x => html`<tr><td class="nowrap">${dm(x.date)}</td><td class="nowrap">${customerId(x.borrower_id)}</td><td><a href="#/borrowers/${x.borrower_id}">${x.borrower}</a></td><td>${x.mobile}</td><td>${x.agent}</td><td class="r">${rs(x.principal)}</td><td class="r">${rs(x.interest)}</td><td class="r"><b>${rs(x.amount)}</b></td><td class="r">${rs(x.grand)}</td></tr>`)}</tbody>
        <tfoot><tr><th colspan="5">${plural(r.count, 'collection')}</th><td class="r">${rs(r.total.principal)}</td><td class="r">${rs(r.total.interest)}</td><td class="r">${rs(r.total.amount)}</td><td></td></tr></tfoot></table></div>
        <p class="quiet">Grand total is everything that borrower has paid on the loan up to that day.${r.count > r.rows.length ? ` Showing the latest ${r.rows.length} of ${r.count}. The Excel file has them all.` : ''} The Excel file also has the address, date of birth, PAN and Aadhaar ending.</p>`
          : html`<p class="quiet">No collections in these dates.</p>`
      }`,
    mount: (el: HTMLElement) => {
      onSubmit($<HTMLFormElement>('form', el), async v => {
        if (v.from > v.to) throw new ApiError(400, { error: 'The From date must be before the To date.', field: 'from' });
        go('#/report?' + new URLSearchParams(v));
      });
      $('#print', el).onclick = () => print();
    },
  };
}

// ---------- expenses ----------

const KINDS: [ExpenseKind, string][] = [
  ['emi', 'EMI paid'],
  ['rent', 'Office rent'],
  ['salary', 'Salary paid'],
  ['other', 'Other expenses'],
];
const kindName = Object.fromEntries(KINDS);

async function expensesPage(query: URLSearchParams) {
  const t = todayIST(),
    month = t.slice(0, 8) + '01',
    from = query.get('from') || month,
    to = query.get('to') || t;
  const b = await api<ExpensesReply>('GET', '/expenses?' + new URLSearchParams({ from, to }));
  const left = b.all.interest - b.all.expenses,
    last = addMonths(month, -1);
  const link = (f: string, u: string, w: string) => html`<a class="pick" href="#/expenses?${new URLSearchParams({ from: f, to: u })}">${w}</a>`;
  return {
    body: html`<header class="page"><h1>Expenses</h1><div class="actions"><button class="btn main" id="add">Add expense</button>
        <a class="btn" href="/api/expenses.csv?${new URLSearchParams({ from, to })}" download>Download for Excel</a><button class="btn" id="print">Print</button></div></header>
      <section><p class="headline"><b>${rs(left)}</b> interest left after expenses</p>
        <p class="under">${rs(b.all.interest)} interest received so far, ${rs(b.all.expenses)} spent.</p>
        ${left < 0 ? html`<p class="warn">Expenses are more than the interest received, so ${rs(-left)} has come from other money.</p>` : ''}</section>
      <form class="filter"><div class="grid">${field({ name: 'from', label: 'From', type: 'date', value: from, max: t })}${field({ name: 'to', label: 'To', type: 'date', value: to, max: t })}
        <div class="actions"><button class="btn main">Show expenses</button></div></div>
        <div class="picks">${link(month, t, 'This month')}${link(last, addDays(month, -1), 'Last month')}${link(t.slice(0, 5) + '01-01', t, 'This year')}</div></form>
      <section><h2>${dmy(from)} to ${dmy(to)}</h2>
        <dl class="facts">${KINDS.map(([k, w]) => fact(w, rs(b.by[k])))}${fact('Total expenses', rs(b.total))}${fact('Interest received', rs(b.interest))}${fact('Interest left', rs(b.interest - b.total))}</dl>
        ${
          b.rows.length
            ? html`<div class="scroll"><table><thead><tr><th>Date</th><th>Expense</th><th>Details</th><th class="r">Amount</th><th><span class="sr">Remove</span></th></tr></thead>
          <tbody>${b.rows.map(x => html`<tr><td class="nowrap">${dmy(x.date)}</td><td>${kindName[x.category]}</td><td>${x.note || ''}</td><td class="r"><b>${rs(x.amount)}</b></td><td class="r"><button class="link" data-del="${x.id}" data-what="${kindName[x.category]}, ${rs(x.amount)} on ${dmy(x.date)}">Remove</button></td></tr>`)}</tbody>
          <tfoot><tr><th colspan="3">Total</th><td class="r">${rs(b.total)}</td><td></td></tr></tfoot></table></div>`
            : html`<p class="quiet">No expenses in these dates.</p>`
        }</section>`,
    mount: (el: HTMLElement) => {
      const again = () => go(location.hash);
      onSubmit($<HTMLFormElement>('form', el), async v => {
        if (v.from > v.to) throw new ApiError(400, { error: 'The From date must be before the To date.', field: 'from' });
        go('#/expenses?' + new URLSearchParams(v));
      });
      $('#print', el).onclick = () => print();
      $('#add', el).onclick = async () => {
        const client_id = newId();
        if (
          await sheet({
            title: 'Add expense',
            action: 'Add expense',
            body: html`${field({ name: 'category', label: 'Type', options: [['', 'Choose the type'], ...KINDS] })}
            ${field({ name: 'amount', label: 'Amount', prefix: '₹', inputmode: 'numeric', autocomplete: 'off', class: 'big' })}
            ${field({ name: 'date', label: 'Date paid', type: 'date', value: t, max: t })}
            ${field({ name: 'note', label: 'Details', hint: 'Who was paid, or what for. Needed for other expenses.', maxlength: 120 })}
            <p class="sum">${rs(left)} interest is left before this.</p>`,
            run: v => {
              if (!v.category) throw new ApiError(400, { error: 'Choose the type of expense.', field: 'category' });
              return api('POST', '/expenses', { ...v, client_id, amount: needRupees(v.amount) });
            },
          })
        ) {
          again();
          toast('Expense added.');
        }
      };
      el.onclick = async e => {
        const x = near(e, '[data-del]');
        if (
          x &&
          (await sheet({
            title: 'Remove this expense?',
            danger: true,
            action: 'Remove expense',
            body: html`<p>${x.dataset.what}. It will stop counting, and the removal is noted in Settings.</p>`,
            run: () => api('POST', `/expenses/${x.dataset.del}/delete`),
          }))
        ) {
          again();
          toast('Expense removed.');
        }
      };
    },
  };
}

// ---------- backup ----------

const istDay = (at: string) => new Date(Date.parse(at) + 19800000).toISOString().slice(0, 10);
const fileSize = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);

async function backupPage() {
  const b = await api<BackupsReply>('GET', '/backups');
  return {
    body: html`<header class="page"><h1>Backup</h1><div class="actions"><button class="btn main" data-get="">Download backup now</button></div></header>
      ${b.problem ? html`<p class="warn"><b>The automatic backup failed.</b> ${b.problem}</p>` : ''}
      <section><p>${b.last_download ? html`Last downloaded on <b>${dmy(istDay(b.last_download))}</b>.` : 'You have not downloaded a backup yet.'}
          The zip file holds all your records up to this minute. Copy it to a pen drive once a week.</p>
        <p class="warn"><b>Keep the file private.</b> It can open every borrower’s details and Aadhaar number. Do not send it by WhatsApp or email.</p></section>
      <section><h2>Weekly backups</h2>
        <p class="quiet">Made by itself every Sunday. If the app is closed that day, it is made the next time the app runs. The last 12 stay on the office computer.</p>
        ${
          b.weekly.length
            ? html`<div class="scroll"><table class="narrow"><thead><tr><th>Made on</th><th class="r">Size</th><th><span class="sr">Download</span></th></tr></thead>
          <tbody>${b.weekly.map(w => html`<tr><td>${dmy(w.date)}</td><td class="r">${fileSize(w.size)}</td><td class="r"><button class="link" data-get="${w.name}" data-day="${dmy(w.date)}">Download</button></td></tr>`)}</tbody></table></div>`
            : html`<p class="quiet">The first one is made after you give your first loan.</p>`
        }</section>
      <section><h2>To put a backup back</h2>
        <ol class="steps"><li>Close the black app window on the office computer.</li><li>In the Sau Din folder, rename the folder “data” to “data-old”.</li><li>Unzip the backup and copy its “data” folder into the Sau Din folder.</li><li>Open Start.bat, log in and check your totals.</li></ol>
        <p class="quiet">Anything entered after that backup was made will be missing. These steps are also inside the zip file.</p></section>`,
    mount: (el: HTMLElement) => {
      el.onclick = async e => {
        const t = near(e, '[data-get]');
        if (!t) return;
        if (/\bSauDinApp\//.test(navigator.userAgent)) return toast('Open the office page in a browser on your computer to download a backup.');
        const name = t.dataset.get;
        const saved = await sheet({
          title: name ? `Download backup of ${t.dataset.day}` : 'Download backup',
          action: 'Download',
          body: field({
            name: 'current',
            label: 'Your password',
            type: 'password',
            autocomplete: 'current-password',
            hint: 'Asked again because this file holds everything.',
          }),
          run: v => download('/backups/download', { current: v.current, name: name || undefined }),
        });
        if (saved) {
          go('#/backup');
          toast(`${saved} is in your Downloads folder.`);
        }
      };
    },
  };
}

async function settingsPage() {
  const s = await api<SettingsReply>('GET', '/settings');
  return {
    body: html`<header class="page"><h1>Settings</h1><div class="actions"><button class="btn" id="pw">Change password</button><button class="btn" id="out">Log out</button></div></header>
      <section><h2>Loan amounts agents can give</h2>
        <div class="scroll"><table class="narrow"><thead><tr><th class="r">To pay back</th><th class="r">Cash given</th><th class="r">Interest</th><th class="r">Each day</th><th class="r">Days</th><th><span class="sr">Remove</span></th></tr></thead><tbody>
        ${s.plans.filter(p => p.kind === 'daily').map(p => html`<tr><td class="r"><b>${rs(p.total)}</b></td><td class="r">${rs(p.principal)}</td><td class="r">${rs(p.total - p.principal)}</td><td class="r">${rs(p.total / p.days)}</td><td class="r">${p.days}</td><td class="r"><button class="link" data-del="${p.id}">Remove</button></td></tr>`)}</tbody></table></div>
        <div class="scroll"><table class="narrow"><thead><tr><th class="r">Monthly interest loan</th><th class="r">Interest each month</th><th><span class="sr">Remove</span></th></tr></thead><tbody>
        ${s.plans.filter(p => p.kind === 'monthly').map(p => html`<tr><td class="r"><b>${rs(p.principal)}</b></td><td class="r">${rs(p.monthly)}</td><td class="r"><button class="link" data-del="${p.id}">Remove</button></td></tr>`)}</tbody></table></div>
        <p class="quiet">Agents can give any loan on these lists. Remove one to stop them giving it.</p>
        <div class="actions"><button class="btn" data-plan="daily">Add a daily loan</button><button class="btn" data-plan="monthly">Add a monthly interest loan</button></div></section>
      <section><h2>Business</h2><form class="sheetform">
        ${field({ name: 'business', label: 'Business name', value: s.business })}
        ${field({
          name: 'aadhaar_mode',
          label: 'Aadhaar numbers',
          value: s.aadhaar_mode,
          options: [
            ['full', 'Keep all 12 digits, locked'],
            ['last4', 'Keep only the last 4 digits'],
          ],
          hint: s.full_aadhaar
            ? `${plural(s.full_aadhaar, 'full number')} stored now. Choosing the last 4 digits erases them.`
            : 'Agents always see the last 4 digits only.',
        })}
        ${field({
          name: 'receipts',
          label: 'Receipt to the borrower',
          value: s.receipts,
          options: [
            ['ask', 'Offer WhatsApp or SMS after each collection'],
            ['off', 'Do not offer'],
          ],
          hint: 'The message goes from the phone of whoever collected. They tap Send.',
        })}
        <div class="actions"><button class="btn main">Save settings</button></div></form></section>
      <section><h2>Recent changes</h2>${s.activity.length ? html`<ul class="rows log">${s.activity.map(a => html`<li><span>${a.action}</span><small>${a.name || ''}, ${new Date(a.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</small></li>`)}</ul>` : html`<p class="quiet">Cancelled entries, password resets and edits will be listed here.</p>`}</section>`,
    mount: (el: HTMLElement) => {
      $('#pw', el).onclick = passwordSheet;
      $('#out', el).onclick = logOut;
      onSubmit($<HTMLFormElement>('form', el), async v => {
        if (
          v.aadhaar_mode === 'last4' &&
          s.full_aadhaar &&
          !(await sheet({
            title: `Erase ${plural(s.full_aadhaar, 'full Aadhaar number')}?`,
            danger: true,
            action: 'Erase and save',
            body: html`<p>Only the last 4 digits will remain, and this cannot be undone. Backups made before now still hold the full numbers. The office computer replaces its daily copies within 30 days and its weekly ones within 12 weeks. Delete older files you downloaded yourself.</p>`,
            run: () => true,
          }))
        )
          return;
        await api('PUT', '/settings', v);
        session.me.business = v.business;
        session.me.aadhaar_mode = v.aadhaar_mode;
        session.me.receipts = v.receipts;
        document.title = v.business;
        $('.brand').textContent = v.business;
        go('#/settings');
        toast('Settings saved.');
      });
      el.onclick = async e => {
        const kind = near(e, '[data-plan]')?.dataset.plan;
        if (kind) {
          if (
            await sheet({
              title: kind === 'monthly' ? 'Add a monthly interest loan' : 'Add a daily loan',
              action: 'Add loan',
              body: kind === 'monthly' ? monthlyTerms() : dailyTerms(),
              run: v => api('POST', '/plans', readTerms(v, kind)),
            })
          ) {
            go('#/settings');
            toast('Loan added to the list.');
          }
          return;
        }
        const t = near(e, '[data-del]');
        if (t)
          try {
            await api('POST', `/plans/${t.dataset.del}/delete`);
            go('#/settings');
            toast('Removed. Loans already given do not change.');
          } catch (x) {
            toast((x as Error).message);
          }
      };
    },
  };
}

export const routes: Page[] = [
  [/^\/$/, home, '/'],
  [/^\/dashboard$/, dashboardPage, '/dashboard'],
  [/^\/agents$/, agentsPage, '/agents'],
  [/^\/agents\/(\d+)$/, agentPage, '/agents'],
  [/^\/borrowers$/, borrowerList, '/borrowers'],
  [/^\/borrowers\/(\d+)$/, borrowerPage, '/borrowers'],
  [/^\/borrowers\/(\d+)\/edit$/, editBorrower, '/borrowers'],
  [/^\/loans\/new$/, newLoan, '/loans/new'],
  [/^\/report$/, reportPage, '/report'],
  [/^\/expenses$/, expensesPage, '/expenses'],
  [/^\/backup$/, backupPage, '/backup'],
  [/^\/settings$/, settingsPage, '/settings'],
];
