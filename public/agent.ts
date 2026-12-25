// The agent's phone.
import type { Loan, MyRecordReply, TodayReply } from '../lib/types.ts';
import {
  $,
  $$,
  $maybe,
  near,
  html,
  rs,
  dm,
  dmy,
  todayIST,
  plural,
  customerId,
  api,
  toast,
  session,
  go,
  credit,
  type ApiError,
  type Me,
  type Page,
} from './ui.js';
import { borrowerPage, borrowerList, editBorrower, newLoan, collectSheet, receiptSheet, receiptsOn, passwordSheet, logOut, type Payment } from './shared.js';

const icon = (d: string) => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
export const frame = (me: Me) => html`<div class="phone">
  <header class="top"><b>${me.business}</b><span>${me.user.name}</span></header>
  <main id="main"></main>
  ${credit}
  <nav class="tabs" aria-label="Main">
    <a href="#/">${icon('M4 5h16v15H4zM4 10h16M9 3v4M15 3v4M8.500 15l2.500 2.500 4.500-5')}Today</a>
    <a href="#/borrowers">${icon('M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-4 3-7 7-7s7 3 7 7M16 4a4 4 0 0 1 0 7M18 15c2.500 1 4 3 4 6')}Borrowers</a>
    <a href="#/loans/new">${icon('M12 4v16M4 12h16')}New loan</a>
    <a href="#/record">${icon('M5 3h14v18H5zM9 8h6M9 12h6M9 16h3')}My record</a></nav></div>`;

// ---------- entries waiting for signal ----------
// A collection is written to the phone first, then sent. The server counts each entry id once,
// so sending twice is harmless and nothing is lost when the signal drops.

type Waiting = Payment & { borrower: string; refused?: string };
const key = (k: string) => `${k}:${session.me.user.id}`;
const read = <T>(k: string, empty: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key(k)) ?? 'null') ?? empty;
  } catch {
    return empty;
  }
};
const write = (k: string, v: unknown) => localStorage.setItem(key(k), JSON.stringify(v));
const waiting = () => read<Waiting[]>('queue', []);

// Only one send runs at a time. Anything added while it runs is picked up before it ends.
let sending: Promise<number> | null = null;
function flush() {
  if (!sending)
    sending = sendAll().finally(() => {
      sending = null;
    });
  return sending;
}
async function sendAll() {
  let sent = 0,
    next: Waiting | undefined;
  while ((next = waiting().find(q => !q.refused))) {
    const { borrower, refused, ...body } = next;
    try {
      await api('POST', '/collections', body);
      sent++;
      write(
        'queue',
        waiting().filter(q => q.client_id !== body.client_id),
      );
    } catch (e) {
      const x = e as ApiError;
      if (x.status === 0 || x.status === 401 || x.status >= 500) break;
      write(
        'queue',
        waiting().map(q => (q.client_id === body.client_id ? { ...q, refused: x.message } : q)),
      );
    }
  }
  return sent;
}

let started = false;
export function start() {
  const tick = async () => {
    if (!session.me?.user || !waiting().some(e => !e.refused)) return;
    if ((await flush()) && /^#?\/?$/.test(location.hash) && !$maybe('dialog[open]')) {
      go('#/');
      toast('Waiting collections are now sent to the office.');
    }
  };
  if (!started) {
    started = true;
    addEventListener('online', tick);
    setInterval(tick, 20000);
  }
  tick();
}

// ---------- today ----------

async function home() {
  const t = todayIST();
  let data: TodayReply,
    offline = false;
  await flush();
  try {
    data = await api<TodayReply>('GET', '/today');
    write('today', data);
  } catch (e) {
    const saved = (e as ApiError).status === 0 && read<TodayReply | null>('today', null);
    if (!saved) throw e;
    data = saved;
    offline = true;
  }

  const queue = waiting(),
    good = queue.filter(q => !q.refused);
  const stale = data.today !== t;
  const loans = data.loans.map(l => {
    const mine = good.filter(q => q.loan_id === l.id);
    const extra = mine.reduce((n, q) => n + q.amount, 0);
    const extraToday = mine.filter(q => q.date === t).reduce((n, q) => n + q.amount, 0);
    return {
      ...l,
      paid_today: (stale ? 0 : l.paid_today) + extraToday,
      balance: mine.some(q => q.close) ? 0 : l.balance - extra,
      ...(l.kind === 'monthly' ? { interest_due: Math.max(0, l.interest_due! - extra), interest_got: l.interest_got + extra } : {}),
      behind: Math.max(0, l.behind - extra),
      waiting: extraToday > 0,
    };
  });
  const done = loans.filter(l => l.paid_today > 0);
  const rest = loans.filter(l => !l.paid_today && l.balance > 0);
  const todo = rest
    .filter(l => l.due_today > 0 || l.behind > 0 || (stale && (l.kind === 'monthly' ? l.next_due! <= t : l.day_no >= 0)))
    .sort((a, b) => a.address.localeCompare(b.address));
  const soon = rest.filter(l => !todo.includes(l));
  const got = done.reduce((n, l) => n + l.paid_today, 0);
  const due = loans.reduce((n, l) => n + (l.due_today || 0), 0);
  const ask = (l: Loan) => (l.kind === 'monthly' ? Math.min(l.monthly, l.interest_due || l.monthly) : Math.min(l.balance, l.due_today || l.daily));

  return {
    body: html`
      <section class="today">
        <p class="headline"><b>${rs(got)}</b> of ${rs(due)}</p>
        <span class="bar" role="img" aria-label="${due ? Math.round((got / due) * 100) : 0}% collected"><i style="width:${due ? Math.min(100, (got / due) * 100) : 0}%"></i></span>
        <p class="under">${dmy(t)}. ${todo.length ? `${plural(todo.length, 'visit')} left.` : loans.length ? 'All visits done.' : ''}</p>
      </section>
      ${offline ? html`<p class="warn">Cannot reach the office. You can keep collecting. Entries are saved on this phone and sent when the connection returns.</p>` : ''}
      ${good.length && !offline ? html`<p class="warn">${plural(good.length, 'collection')} waiting to be sent.</p>` : ''}
      ${queue.filter(q => q.refused).map(q => html`<div class="warn"><p><b>${rs(q.amount)} from ${q.borrower} on ${dm(q.date)} was not accepted.</b> ${q.refused}</p><button class="btn small" data-drop="${q.client_id}">Remove this entry</button></div>`)}
      ${
        todo.length
          ? html`<h2>To collect</h2><ul class="round">${todo.map(
              l => html`<li>
        <a href="#/borrowers/${l.borrower_id}"><b>${l.borrower}</b><small>${customerId(l.borrower_id)}, ${l.address}</small>${l.kind === 'monthly' ? html`<small>Monthly interest</small>` : ''}${l.behind ? html`<span class="late">${l.term_over ? `${rs(l.behind)} left, ${l.days} days over` : `${rs(l.behind)} behind`}</span>` : ''}</a>
        <button class="btn main" data-collect="${l.id}">Collect ${rs(ask(l))}</button></li>`,
            )}</ul>`
          : ''
      }
      ${
        done.length
          ? html`<h2>Collected today</h2><ul class="round done">${done.map(
              l => html`<li>
        <a href="#/borrowers/${l.borrower_id}"><b>${l.borrower}</b><small>${customerId(l.borrower_id)}, ${l.waiting ? 'waiting to be sent' : l.balance > 0 ? `${rs(l.balance)} left to pay` : 'loan fully paid'}</small></a><span class="stamp">${rs(l.paid_today)}</span></li>`,
            )}</ul>`
          : ''
      }
      ${soon.length ? html`<h2>Nothing due today</h2><ul class="round">${soon.map(l => html`<li><a href="#/borrowers/${l.borrower_id}"><b>${l.borrower}</b><small>${customerId(l.borrower_id)}, ${l.kind === 'monthly' ? `monthly interest, next on ${dm(l.next_due!)}` : l.day_no < 1 ? 'starts tomorrow' : 'paid ahead'}</small></a>${l.kind === 'monthly' ? html`<button class="btn" data-collect="${l.id}">Collect</button>` : ''}</li>`)}</ul>` : ''}
      ${loans.length ? '' : html`<div class="empty"><h1>No loans yet</h1><p>When you give a loan, the borrower appears here each day until it is paid.</p><div class="actions"><a class="btn main" href="#/loans/new">Give a loan</a></div></div>`}`,
    mount: (el: HTMLElement) => {
      el.onclick = async e => {
        const drop = near(e, '[data-drop]');
        if (drop) {
          write(
            'queue',
            waiting().filter(q => q.client_id !== drop.dataset.drop),
          );
          return go('#/');
        }
        const b = near(e, '[data-collect]');
        if (!b) return;
        const l = loans.find(x => x.id === Number(b.dataset.collect))!;
        const entry = await collectSheet(l, async x => {
          write('queue', [...waiting(), { ...x, borrower: l.borrower }]);
          await flush();
        });
        if (!entry || entry === true) return;
        const left = waiting().find(q => q.client_id === entry.client_id);
        go('#/');
        if (left?.refused) return toast('The office did not accept this entry. See the reason on top.');
        const saved = left ? 'Saved on this phone. It goes to the office when the connection returns.' : `${rs(entry.amount)} saved for ${l.borrower}.`;
        if (!receiptsOn()) return toast(saved);
        // Works with no internet too: an SMS needs only mobile signal, and WhatsApp sends it later.
        receiptSheet(l, { ...entry, closes: entry.close, paid: l.total - l.balance + entry.amount, by: session.me.user.name }, saved);
      };
    },
  };
}

async function record() {
  const { book: a, days } = await api<MyRecordReply>('GET', '/my-record');
  const fact = (k: string, v: unknown, n?: string) => html`<div><dt>${k}</dt><dd>${v}${n ? html`<small>${n}</small>` : ''}</dd></div>`;
  return {
    body: html`<header class="page"><h1>My record</h1><div class="actions"><button class="btn" id="pw">Change password</button><button class="btn" id="out">Log out</button></div></header>
      <dl class="facts">${fact('Cash with me', rs(a.cash))}${fact('Interest with me', rs(a.interest_held), a.interest_held ? 'Hand this to the office' : '')}${fact('Cash lent', rs(a.lent))}${fact('Total collected', rs(a.collected))}
        ${fact('Lent amount received', rs(a.principal_back))}${fact('Interest collected', rs(a.interest))}${fact('Left to collect', rs(a.to_collect), plural(a.active_loans, 'running loan'))}</dl>
      <h2>Day by day</h2>${
        days.length
          ? html`<div class="scroll"><table class="tight"><thead><tr><th>Date</th><th class="r">Lent amount received</th><th class="r">Interest</th><th class="r">Total</th><th class="r">New lending</th></tr></thead>
      <tbody>${days.map((d, i) => html`<tr ${i >= 14 ? 'hidden' : ''}><td class="nowrap">${dm(d.date)}</td><td class="r">${rs(d.principal)}</td><td class="r">${rs(d.interest)}</td><td class="r"><b>${rs(d.amount)}</b></td><td class="r">${d.lent ? rs(d.lent) : ''}</td></tr>`)}</tbody></table></div>${days.length > 14 ? html`<div class="actions"><button class="btn small" id="all">Show all ${days.length} days</button></div>` : ''}`
          : html`<p class="quiet">Nothing recorded yet.</p>`
      }`,
    mount: (el: HTMLElement) => {
      $maybe('#all', el)?.addEventListener('click', e => {
        $$('tr[hidden]', el).forEach(r => {
          r.hidden = false;
        });
        (e.target as Element).remove();
      });
      $('#pw', el).onclick = passwordSheet;
      $('#out', el).onclick = async () => {
        await flush();
        if (waiting().some(q => !q.refused)) return toast('Some collections are not sent yet. Wait for signal, then log out.');
        localStorage.removeItem(key('today'));
        logOut();
      };
    },
  };
}

export const routes: Page[] = [
  [/^\/$/, home, '/'],
  [/^\/borrowers$/, borrowerList, '/borrowers'],
  [/^\/borrowers\/(\d+)$/, borrowerPage, '/borrowers'],
  [/^\/borrowers\/(\d+)\/edit$/, editBorrower, '/borrowers'],
  [/^\/loans\/new$/, newLoan, '/loans/new'],
  [/^\/record$/, record, '/record'],
];
