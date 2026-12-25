// Screens used by both the lender and the agents.
import type {
  AgentsReply,
  Borrower,
  BorrowerListRow,
  BorrowerReply,
  BorrowersReply,
  Entry,
  Loan,
  LoanKind,
  LoanWithEntries,
  NewLoanReply,
  PlansReply,
} from '../lib/types.ts';
import {
  $,
  $$,
  $maybe,
  near,
  box,
  fill,
  html,
  rs,
  dmy,
  dm,
  addDays,
  addMonths,
  monthsBegun,
  closingInterest,
  todayIST,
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
  paise,
  session,
  go,
  type Safe,
  type Values,
  type View,
} from './ui.js';

const isLender = () => session.me.user.role === 'lender';

// ---------- the 100-day card ----------

export function dayCard(loan: LoanWithEntries) {
  const today = todayIST();
  const got = new Map<string, number>();
  for (const e of loan.entries) if (!e.voided_at) got.set(e.date, (got.get(e.date) || 0) + e.amount);
  let paid = 0;
  const cells = [];
  for (let n = 1; n <= loan.days; n++) {
    const date = addDays(loan.start_date, n),
      amt = got.get(date) || 0;
    const wasDone = paid >= loan.total;
    paid += amt;
    const [state, words] =
      amt >= loan.daily
        ? ['full', `${rs(amt)} collected`]
        : amt > 0
          ? ['part', `only ${rs(amt)} collected`]
          : wasDone || loan.status === 'cancelled'
            ? ['off', 'nothing due']
            : date > today
              ? ['next', 'not yet due']
              : paid >= n * loan.daily
                ? ['off', 'already paid ahead']
                : date === today
                  ? ['now', 'due today']
                  : ['miss', 'missed'];
    cells.push(html`<li class="${state}${date === today ? ' today' : ''}" title="Day ${n}, ${dmy(date)}: ${words}">
      <span class="n">${n}</span>${amt && amt !== loan.daily ? html`<span class="amt">${(amt / 100).toLocaleString('en-IN')}</span>` : ''}<span class="sr">${words}</span></li>`);
  }
  return html`<ol class="card100" aria-label="Day by day collections">${cells}</ol>
    <p class="key"><span class="full">Paid</span><span class="part">Part paid</span><span class="miss">Missed</span></p>`;
}

// ---------- month by month, for monthly interest loans ----------

function monthCard(loan: LoanWithEntries) {
  const today = todayIST(),
    got = loan.interest_got;
  // A running loan shows every month up to the next one due. A closed one stops at the month it closed.
  const lastDay = loan.status === 'closed' ? loan.entries.filter(e => !e.voided_at).at(-1)!.date : addDays(today, 1);
  const shown = Math.max(monthsBegun(loan.start_date, lastDay), Math.ceil(got / loan.monthly));
  const cells = [];
  for (let n = 1; n <= shown; n++) {
    const date = addMonths(loan.start_date, n),
      paid = Math.max(0, Math.min(loan.monthly, got - (n - 1) * loan.monthly));
    const [state, words] =
      paid >= loan.monthly
        ? ['full', 'Paid']
        : paid > 0
          ? ['part', `${rs(paid)} paid`]
          : loan.status !== 'active'
            ? ['off', 'Not charged']
            : date < today
              ? ['miss', 'Missed']
              : date === today
                ? ['now', 'Due today']
                : ['next', 'Not yet due'];
    cells.push(html`<li class="${state}${date === today && loan.status === 'active' ? ' today' : ''}"><b>${dm(date)}</b><span>${words}</span></li>`);
  }
  return html`<ol class="months" aria-label="Month by month interest">${cells}</ol>`;
}

// ---------- who handled the cash (office only) ----------
// Cash that the office pays out or takes in itself never passes through the agent's hands.
const cashBy = (question: string, agentLabel: string) =>
  isLender()
    ? html`<fieldset class="who"><legend>${question}</legend>
  <label class="tick"><input type="radio" name="cash_by" value="office" checked><span>The office (you)</span></label>
  <label class="tick"><input type="radio" name="cash_by" value="agent"><span>${agentLabel}</span></label></fieldset>`
    : '';

export const deleteBorrower = (id: number, name: string) =>
  sheet({
    title: `Delete ${name}, ${customerId(id)}?`,
    danger: true,
    action: 'Delete borrower',
    body: html`<p>Their details and any cancelled loans are removed from the app. This cannot be undone.</p>
    <p class="quiet">Backups made before now still have them. ${customerId(id)} will not be given to anyone else.</p>`,
    run: () => api('POST', `/borrowers/${id}/delete`),
  });

// ---------- receipt to the borrower ----------
// Sent from the agent's own WhatsApp or SMS. "Rs" instead of the rupee sign keeps an SMS to normal length.

/** A collection as it is sent to the server. client_id stops it being counted twice. */
export interface Payment {
  client_id: string;
  loan_id: number;
  amount: number;
  date: string;
  close?: boolean;
  cash_by?: string;
}
type Send = (p: Payment) => Promise<unknown>;
type Receipt = Pick<Entry, 'amount' | 'date' | 'by'> & { paid: number; closes?: boolean };

const rupee = (p: number) => 'Rs ' + (p / 100).toLocaleString('en-IN');
export function receiptText(l: Loan, e: Receipt) {
  const head = `${session.me.business}\nReceipt for ${l.borrower} (${customerId(l.borrower_id)})\n${rupee(e.amount)} received on ${dmy(e.date)}.`;
  let rest;
  if (l.kind === 'monthly') {
    rest = e.closes
      ? `Loan ${rupee(l.principal)} returned${e.amount > l.principal ? ` with interest ${rupee(e.amount - l.principal)}` : ''}. Your loan is closed.`
      : `Interest on your ${rupee(l.principal)} loan. The loan amount is still to be returned.`;
  } else {
    const left = l.total - e.paid;
    rest = left > 0 ? `Paid so far ${rupee(e.paid)} of ${rupee(l.total)}. Left to pay ${rupee(left)}.` : `All ${rupee(l.total)} paid. Your loan is closed.`;
  }
  return `${head}\n${rest}\nCollected by ${e.by}. Thank you.`;
}

// Opens WhatsApp or the SMS app with the receipt typed in. The agent taps Send there.
export function receiptSheet(l: Loan, e: Receipt, status?: string) {
  const text = receiptText(l, e),
    to = encodeURIComponent(text);
  const oldApp = /\bSauDinApp\/1\b/.test(navigator.userAgent);
  return sheet({
    title: `Send receipt to ${l.borrower}?`,
    closeLabel: 'Not now',
    body: html`${status ? html`<p class="saved">${status}</p>` : ''}
      <pre class="receipt">${text}</pre>
      <p class="quiet">Opens WhatsApp or SMS on this phone with the message ready, to ${l.mobile}. Tap Send there.</p>
      <div class="actions send"><a class="btn main" data-send href="https://wa.me/91${l.mobile}?text=${to}" target="_blank" rel="noopener">WhatsApp</a>
        <a class="btn main" data-send data-sms href="sms:+91${l.mobile}?body=${to}">SMS</a></div>`,
    mount: d =>
      d.addEventListener('click', ev => {
        const a = near(ev, '[data-send]');
        if (!a) return;
        if (oldApp && a.dataset.sms !== undefined) {
          ev.preventDefault();
          toast('Install the new Sau Din app to send SMS. WhatsApp works now.');
          return;
        }
        setTimeout(() => d.close(), 400);
      }),
  });
}
export const receiptsOn = () => session.me.receipts !== 'off';

// ---------- collecting money ----------

function collectMonthly(loan: Loan, send: Send) {
  const t = todayIST(),
    back = addDays(t, -7),
    full = (d: string) => loan.principal + closingInterest(loan, d);
  const usual = Math.min(loan.monthly, loan.interest_due || loan.monthly);
  const choice = (v: string, title: string, note: string) =>
    html`<label class="plan"><input type="radio" name="what" value="${v}" ${v === 'interest' ? 'checked' : ''}><span><b>${title}</b><span>${note}</span></span></label>`;
  return sheet({
    title: `Collect from ${loan.borrower}, ${customerId(loan.borrower_id)}`,
    action: 'Save collection',
    body: html`
      <div class="plans two-up" role="radiogroup" aria-label="What is being paid">
        ${choice('interest', 'Interest only', 'The loan stays open')}${choice('close', 'Full loan and interest', 'The loan closes')}</div>
      ${field({ name: 'amount', label: 'Amount collected', prefix: '₹', value: usual / 100, inputmode: 'numeric', autocomplete: 'off', class: 'big' })}
      ${field({ name: 'date', label: 'Collected on', type: 'date', value: t, max: t, min: isLender() || loan.start_date > back ? loan.start_date : back })}
      ${cashBy('Who received the cash?', `The agent, ${loan.agent}`)}
      <p class="sum" id="why" aria-live="polite"></p>`,
    mount: d => {
      const f = $<HTMLFormElement>('form', d),
        why = $('#why', d);
      const explain = () => {
        const closing = box(f, 'what').value === 'close',
          day = box(f, 'date').value || t;
        why.textContent = closing
          ? `${rs(loan.principal)} loan and ${rs(closingInterest(loan, day))} interest.${isLender() ? ' You can enter less if you are letting some interest go.' : ''}`
          : loan.interest_due
            ? `${rs(loan.interest_due)} interest is due now.`
            : `Interest is paid up. The next ${rs(loan.monthly)} is due on ${dmy(loan.next_due!)}.`;
        return closing ? full(day) : usual;
      };
      f.addEventListener('change', e => {
        const { name } = e.target as HTMLInputElement;
        if (name === 'amount') return;
        const a = explain();
        if (name === 'what' || box(f, 'what').value === 'close') box(f, 'amount').value = String(a / 100);
      });
      explain();
      setTimeout(() => box(f, 'amount').select());
    },
    run: async v => {
      const amount = needRupees(v.amount);
      if (!v.date) throw new ApiError(400, { error: 'Enter the collection date.', field: 'date' });
      const close = v.what === 'close';
      if (close && !isLender() && amount !== full(v.date))
        throw new ApiError(400, { error: `${rs(full(v.date))} closes this loan. Only the office can accept less interest.`, field: 'amount' });
      const entry: Payment = { client_id: newId(), loan_id: loan.id, amount, date: v.date, close, cash_by: v.cash_by };
      await send(entry);
      return entry;
    },
  });
}

export function collectSheet(loan: Loan, send: Send) {
  if (loan.kind === 'monthly') return collectMonthly(loan, send);
  const t = todayIST();
  const usual = Math.min(loan.due_today || loan.daily, loan.balance);
  const choices: [number, string][] = [[usual, 'One day']];
  if (loan.behind > 0 && !loan.term_over) choices.push([Math.min(loan.balance, loan.behind + (loan.due_today || 0)), 'All that is due']);
  choices.push([loan.balance, 'Full balance']);
  const seen = new Set<number>();
  const first = addDays(loan.start_date, 1),
    back = addDays(t, -7);
  return sheet({
    title: `Collect from ${loan.borrower}, ${customerId(loan.borrower_id)}`,
    action: 'Save collection',
    body: html`
      ${field({ name: 'amount', label: 'Amount collected', prefix: '₹', value: usual / 100, inputmode: 'numeric', autocomplete: 'off', class: 'big' })}
      <div class="picks">${choices.filter(([a]) => a > 0 && !seen.has(a) && seen.add(a)).map(([a, w]) => html`<button type="button" class="pick" data-amt="${a / 100}"><b>${rs(a)}</b> ${w}</button>`)}</div>
      ${field({ name: 'date', label: 'Collected on', type: 'date', value: t, max: t, min: isLender() || first > back ? first : back })}
      ${cashBy('Who received the cash?', `The agent, ${loan.agent}`)}
      <p class="sum">${rs(loan.balance)} is left to pay before this.</p>`,
    mount: d => {
      $('.picks', d).onclick = e => {
        const b = near(e, '[data-amt]');
        if (b) $<HTMLInputElement>('[name=amount]', d).value = b.dataset.amt!;
      };
      setTimeout(() => $<HTMLInputElement>('[name=amount]', d).select());
    },
    run: async v => {
      const amount = needRupees(v.amount);
      if (amount > loan.balance) throw new ApiError(400, { error: `Only ${rs(loan.balance)} is left to pay on this loan.`, field: 'amount' });
      if (!v.date) throw new ApiError(400, { error: 'Enter the collection date.', field: 'date' });
      const entry: Payment = { client_id: newId(), loan_id: loan.id, amount, date: v.date, cash_by: v.cash_by };
      await send(entry);
      return entry;
    },
  });
}

// ---------- borrower page ----------

const money = (label: string, value: unknown, note?: string | Safe) =>
  html`<div><dt>${label}</dt><dd>${value}${note ? html`<small>${note}</small>` : ''}</dd></div>`;
const STATUS = { active: 'Running', closed: 'Fully paid', cancelled: 'Cancelled' };

function loanBlock(l: LoanWithEntries, open: boolean) {
  const live = l.entries.filter(e => !e.voided_at);
  let grand = 0;
  const rows = l.entries.map(e => ({ ...e, grand: e.voided_at ? null : (grand += e.amount) })).reverse();
  return html`<details class="loan" ${open ? 'open' : ''} data-loan="${l.id}">
    <summary><b>${rs(l.total)} ${l.kind === 'monthly' ? 'monthly interest loan' : 'loan'}</b><span>given ${dmy(l.start_date)}</span><span class="state ${l.status}">${STATUS[l.status]}</span></summary>
    <div class="loan-in">
      <div>
        ${
          l.status === 'active'
            ? html`<div class="actions"><button class="btn main" data-collect="${l.id}">Collect money</button>
          ${isLender() && !live.length ? html`<button class="btn" data-cancel-loan="${l.id}">Cancel this loan</button>` : ''}</div>`
            : ''
        }
        <dl class="facts">
          ${money('Cash given', rs(l.principal), isLender() ? html`by ${l.office_cash ? 'the office' : 'the agent'} <button class="link" data-cashby="${l.id}" data-office="${l.office_cash ? 0 : 1}">Change</button>` : '')}${
            l.kind === 'monthly'
              ? html`${money('Interest each month', rs(l.monthly))}${l.status === 'active' ? money(l.behind ? 'Interest due since' : 'Next interest', dmy(l.next_due!)) : ''}
              ${l.status === 'active' ? money('To close today', rs(l.principal + closingInterest(l, todayIST())), 'full loan and interest') : ''}`
              : html`${money('Interest', rs(l.interest))}${money('Each day', rs(l.daily), `for ${l.days} days`)}${money('Last day', dmy(l.ends_on!))}`
          }
          ${money('Collected', rs(l.paid), `${rs(l.principal_back)} lent amount + ${rs(l.interest_got)} interest`)}
          ${money('Left to pay', rs(l.status === 'cancelled' ? 0 : l.balance), l.kind === 'monthly' && l.interest_due ? `with ${rs(l.interest_due)} interest due` : l.behind ? `${rs(l.behind)} behind` : l.status === 'active' ? 'on time' : '')}
        </dl>
      </div>
      <div>${l.kind === 'monthly' ? monthCard(l) : dayCard(l)}</div>
    </div>
    ${
      rows.length
        ? html`<div class="scroll"><table class="entries"><caption>${l.kind === 'monthly' ? 'Collections' : 'Daily collections'}</caption>
      <thead><tr><th>Date</th><th class="r">Lent amount received</th><th class="r">Interest</th><th class="r">Total collected</th><th class="r">Grand total</th><th>Entered by</th><th><span class="sr">Receipt</span></th>${isLender() ? html`<th><span class="sr">Cancel</span></th>` : ''}</tr></thead>
      <tbody>${rows.map(
        (e, i) => html`<tr class="${e.voided_at ? 'void' : ''}" ${i >= 10 ? 'hidden' : ''}>
        <td>${isLender() ? dmy(e.date) : dm(e.date)}</td>
        ${
          e.voided_at
            ? html`<td class="r" colspan="2">Cancelled: ${e.void_reason}</td><td class="r"><s>${rs(e.amount)}</s></td><td></td>`
            : html`<td class="r">${rs(e.principal)}</td><td class="r">${rs(e.interest)}</td><td class="r"><b>${rs(e.amount)}</b></td><td class="r">${rs(e.grand!)}</td>`
        }
        <td class="nowrap">${e.by}${e.office_cash ? ', cash at office' : ''}</td>
        <td class="r">${e.voided_at ? '' : html`<button class="link" data-receipt="${e.id}">Send receipt</button>`}</td>
        ${isLender() ? html`<td class="r">${e.voided_at ? '' : html`<button class="link" data-void="${e.id}" data-what="${rs(e.amount)} on ${dmy(e.date)}">Cancel entry</button>`}</td>` : ''}</tr>`,
      )}</tbody></table></div>
      ${rows.length > 10 ? html`<button class="btn small" data-more>Show all ${rows.length} entries</button>` : ''}`
        : html`<p class="quiet">No collections yet. ${l.status === 'active' ? `The first one is due on ${dmy(l.kind === 'monthly' ? l.next_due! : addDays(l.start_date, 1))}.` : ''}</p>`
    }
  </details>`;
}

export async function borrowerPage(id: string) {
  const { borrower: b, loans } = await api<BorrowerReply>('GET', '/borrowers/' + id);
  const show = (loans.find(l => l.status === 'active') || loans[0])?.id;
  return {
    body: html`
      <header class="page"><div><h1>${b.name}</h1><p class="cust">Customer ID <b>${customerId(b.id)}</b></p></div>
        <div class="actions">
          <a class="btn" href="tel:+91${b.mobile}">Call ${b.mobile}</a>
          <a class="btn" href="#/loans/new?borrower=${b.id}">Give a new loan</a>
          <a class="btn" href="#/borrowers/${b.id}/edit">Edit details</a>
          ${isLender() && loans.every(l => l.status === 'cancelled') ? html`<button class="btn" id="delete">Delete borrower</button>` : ''}
        </div></header>
      <dl class="facts kyc">
        ${money('Date of birth', dmy(b.dob))}
        ${money('Address', b.address)}
        ${money('Aadhaar number', html`<span id="aad">XXXX XXXX ${b.aadhaar_last4}</span>`, isLender() && b.aadhaar_full ? html`<button class="link" id="reveal">Show full number</button>` : '')}
        ${money('PAN', b.pan || 'Not given')}
        ${money('Mobile', b.mobile)}
        ${money('Alternate mobile', b.alt_mobile ? html`<a href="tel:+91${b.alt_mobile}">${b.alt_mobile}</a>` : 'Not given')}
        ${isLender() ? money('Agent', html`<a href="#/agents/${b.agent_id}">${b.agent}</a>`) : ''}
      </dl>
      ${loans.map(l => loanBlock(l, l.id === show))}`,
    mount: (el: HTMLElement) => {
      const again = () => go(location.hash);
      $maybe('#reveal', el)?.addEventListener('click', async e => {
        const btn = e.target as HTMLButtonElement,
          shown = btn.textContent === 'Hide full number';
        try {
          // Hiding drops the full number from the page; showing it again asks the server again, and is logged again.
          $('#aad', el).textContent = shown
            ? `XXXX XXXX ${b.aadhaar_last4}`
            : (await api<{ aadhaar: string }>('POST', `/borrowers/${b.id}/aadhaar`)).aadhaar.replace(/(\d{4})(?=\d)/g, '$1 ');
          btn.textContent = shown ? 'Show full number' : 'Hide full number';
        } catch (x) {
          toast((x as Error).message);
        }
      });
      el.onclick = async e => {
        if ((e.target as Element).id === 'delete') {
          if (await deleteBorrower(b.id, b.name)) {
            go('#/borrowers');
            toast(`${b.name} is deleted.`);
          }
          return;
        }
        const t = near(e, '[data-collect],[data-void],[data-cancel-loan],[data-more],[data-receipt],[data-cashby]');
        if (!t) return;
        if (t.dataset.cashby) {
          try {
            await api('POST', `/loans/${t.dataset.cashby}/cash-by`, { office: t.dataset.office === '1' });
            again();
            toast('Changed. Cash with the agent is updated.');
          } catch (e) {
            const x = e as ApiError;
            if (x.field === 'cash') sheet({ title: 'Not enough cash', body: html`<p>${x.message}</p>`, closeLabel: 'OK' });
            else toast(x.message);
          }
          return;
        }
        if (t.dataset.receipt) {
          const l = loans.find(x => x.id === Number(t.closest<HTMLElement>('.loan')!.dataset.loan))!;
          let paid = 0,
            entry: Entry | undefined;
          for (const x of l.entries)
            if (!x.voided_at) {
              paid += x.amount;
              if (x.id === +t.dataset.receipt) {
                entry = x;
                break;
              }
            }
          if (!entry) return;
          receiptSheet(l, { ...entry, paid, closes: l.kind === 'monthly' && entry.principal > 0 });
          return;
        }
        if (t.dataset.collect) {
          const l = loans.find(x => x.id === Number(t.dataset.collect))!;
          const done = await collectSheet(l, entry => api('POST', '/collections', entry));
          if (!done || done === true) return;
          again();
          if (!receiptsOn()) return toast(`${rs(done.amount)} saved for ${b.name}.`);
          receiptSheet(
            l,
            { ...done, closes: done.close, paid: l.paid + done.amount, by: done.cash_by === 'agent' ? l.agent : session.me.user.name },
            `${rs(done.amount)} saved.`,
          );
        } else if (t.dataset.void) {
          if (
            await sheet({
              title: 'Cancel this entry?',
              danger: true,
              action: 'Cancel entry',
              body: html`<p>${t.dataset.what} from ${b.name} will stop counting in every total. The entry stays visible with your reason.</p>${field({ name: 'reason', label: 'Reason' })}`,
              run: v => api('POST', `/collections/${t.dataset.void}/void`, v),
            })
          ) {
            again();
            toast('Entry cancelled. The totals are updated.');
          }
        } else if (t.dataset.cancelLoan) {
          if (
            await sheet({
              title: 'Cancel this loan?',
              danger: true,
              action: 'Cancel loan',
              body: html`<p>Use this only if the loan was entered by mistake. It will not count in any total, and this cannot be undone.</p>`,
              run: () => api('POST', `/loans/${t.dataset.cancelLoan}/cancel`),
            })
          ) {
            again();
            toast('Loan cancelled.');
          }
        } else {
          $$('tr[hidden]', t.closest('.loan')!).forEach(r => {
            r.hidden = false;
          });
          t.remove();
        }
      };
    },
  };
}

// ---------- borrower details form ----------

function kycFields(b: Partial<Borrower> = {}, editing = false) {
  const last4 = session.me.aadhaar_mode === 'last4';
  return html`
    ${field({ name: 'name', label: 'Name of borrower', value: b.name, autocomplete: 'off', wide: true })}
    ${field({ name: 'dob', label: 'Date of birth', type: 'date', value: b.dob, max: todayIST() })}
    ${field({ name: 'mobile', label: 'Mobile number', type: 'tel', inputmode: 'numeric', value: b.mobile, maxlength: 14, autocomplete: 'off' })}
    ${field({ name: 'alt_mobile', label: 'Alternate mobile (optional)', type: 'tel', inputmode: 'numeric', value: b.alt_mobile || '', maxlength: 14, autocomplete: 'off' })}
    ${field({ name: 'address', label: 'Address', type: 'textarea', value: b.address, wide: true })}
    ${field({
      name: 'aadhaar',
      label: last4 ? 'Last 4 digits of Aadhaar' : 'Aadhaar number',
      inputmode: 'numeric',
      maxlength: last4 ? 4 : 14,
      autocomplete: 'off',
      hint: editing ? `Ends in ${b.aadhaar_last4}. Leave empty to keep it.` : last4 ? undefined : '12 digits. It is checked for typing mistakes.',
    })}
    ${field({ name: 'pan', label: 'PAN card number (optional)', value: b.pan || '', maxlength: 10, autocapitalize: 'characters', autocomplete: 'off', class: 'caps' })}`;
}
const spaceAadhaar = (el: HTMLElement) =>
  $maybe('[name=aadhaar]', el)?.addEventListener('input', e => {
    const input = e.target as HTMLInputElement;
    if (session.me.aadhaar_mode === 'last4' || input.selectionStart !== input.value.length) return;
    input.value = input.value
      .replace(/\D/g, '')
      .slice(0, 12)
      .replace(/(\d{4})(?=\d)/g, '$1 ');
  });

export async function editBorrower(id: string) {
  const [{ borrower: b }, agents] = await Promise.all([api<BorrowerReply>('GET', '/borrowers/' + id), isLender() ? api<AgentsReply>('GET', '/agents') : null]);
  return {
    body: html`<header class="page"><h1>Edit ${b.name}</h1></header>
      <form class="sheetform"><div class="grid">${kycFields(b, true)}
        ${agents ? field({ name: 'agent_id', label: 'Agent', value: b.agent_id, options: agents.agents.filter(a => a.active || a.id === b.agent_id).map(a => [a.id, a.name]), hint: 'Moving a borrower also moves their running loans.' }) : ''}</div>
        <div class="actions"><button class="btn main">Save changes</button><a class="btn" href="#/borrowers/${b.id}">Back</a></div></form>`,
    mount: (el: HTMLElement) => {
      spaceAadhaar(el);
      onSubmit($<HTMLFormElement>('form', el), async v => {
        await api('PUT', '/borrowers/' + id, v);
        go('#/borrowers/' + id);
        toast('Changes saved.');
      });
    },
  };
}

// ---------- new loan ----------

// Used for a one-off loan here and for the list of loans in Settings.
export const dailyTerms = () => html`${field({ name: 'total', label: 'Amount to pay back', prefix: '₹', inputmode: 'numeric' })}
  ${field({ name: 'principal', label: 'Cash given', prefix: '₹', inputmode: 'numeric' })}${field({ name: 'days', label: 'Days', inputmode: 'numeric', value: 100 })}`;
export const monthlyTerms = () => html`${field({ name: 'm_principal', label: 'Loan amount', prefix: '₹', inputmode: 'numeric' })}
  ${field({ name: 'm_monthly', label: 'Interest each month', prefix: '₹', inputmode: 'numeric' })}`;
/** What the form says. Boxes left empty come out as NaN, and the server refuses those. */
interface Terms {
  kind: LoanKind;
  principal: number;
  monthly?: number;
  total?: number;
  days?: number;
}
export const readTerms = (v: Values, kind: string | undefined): Terms =>
  kind === 'monthly'
    ? { kind, principal: paise(v.m_principal), monthly: paise(v.m_monthly) }
    : { kind: 'daily', total: paise(v.total), principal: paise(v.principal), days: Number(v.days) };

export async function newLoan(query: URLSearchParams): Promise<View> {
  const bid = query.get('borrower');
  const [{ plans }, found, agents] = await Promise.all([
    api<PlansReply>('GET', '/plans'),
    bid ? api<BorrowerReply>('GET', '/borrowers/' + bid) : null,
    isLender() && !bid ? api<AgentsReply>('GET', '/agents') : null,
  ]);
  const who = found?.borrower,
    t = todayIST();
  const monthly = plans.filter(p => p.kind === 'monthly');
  const tile = (id: number | string, title: string, ...lines: string[]) =>
    html`<label class="plan"><input type="radio" name="plan_id" value="${id}"><span><b>${title}</b>${lines.map(x => html`<span>${x}</span>`)}</span></label>`;
  const running = found?.loans.filter(l => l.status === 'active') || [];
  const active = agents?.agents.filter(a => a.active) || [];
  if (agents && !active.length)
    return {
      body: html`<div class="empty"><h1>Add an agent first</h1><p>Every loan belongs to the agent who collects it.</p><div class="actions"><a class="btn main" href="#/agents">Go to agents</a></div></div>`,
    };
  return {
    body: html`<header class="page"><h1>${who ? `New loan for ${who.name}` : 'New loan'}</h1></header>
      ${running.length ? html`<p class="warn">${who?.name} still has ${rs(running.reduce((n, l) => n + l.balance, 0))} to pay on ${plural(running.length, 'running loan')}.</p>` : ''}
      <form class="sheetform">
        ${
          who
            ? ''
            : html`<h2>Borrower</h2><p class="quiet">The app gives a Customer ID when you save.</p><div class="grid">${agents ? field({ name: 'agent_id', label: 'Agent', wide: true, value: query.get('agent') || '', options: [['', 'Choose the agent'], ...active.map(a => [a.id, a.name])] }) : ''}${kycFields()}</div>
          <label class="tick"><input type="checkbox" name="consent" value="1"><span>The borrower agrees to us keeping their Aadhaar, PAN and contact details for this loan.</span></label>`
        }
        <h2>Loan</h2>
        <div class="plans" role="radiogroup" aria-label="Loan amount">
          <p class="plan-head">Paid back a little every day</p>
          ${plans.filter(p => p.kind === 'daily').map(p => tile(p.id, rs(p.total), `Give ${rs(p.principal)}`, `${rs(p.total / p.days)} a day`))}
          ${tile('custom', 'Other', 'Set your own amounts')}
          <p class="plan-head">Interest every month, full loan back at the end</p>
          ${monthly.map(p => tile(p.id, rs(p.principal), `Give ${rs(p.principal)}`, `${rs(p.monthly)} a month`))}
          ${tile('custom-monthly', 'Other', 'Set your own amounts')}
        </div>
        <div class="grid" id="custom" hidden>${dailyTerms()}</div>
        <div class="grid" id="custom-monthly" hidden>${monthlyTerms()}</div>
        <div class="grid">${field({ name: 'start_date', label: 'Date the cash is given', type: 'date', value: t, max: t, min: isLender() ? undefined : addDays(t, -7), hint: html`<span id="start-note">Daily collection starts the next day.</span>` })}</div>
        ${cashBy('Who gives the cash to the borrower?', 'The agent')}
        <p class="sum" id="sum" aria-live="polite">Choose a loan amount.</p>
        <div class="actions"><button class="btn main">Save loan</button></div>
      </form>`,
    mount: (el: HTMLElement) => {
      const f = $<HTMLFormElement>('form', el),
        client_id = newId();
      spaceAadhaar(el);
      const customKind = (v: string | undefined): LoanKind | null => (v === 'custom' ? 'daily' : v === 'custom-monthly' ? 'monthly' : null);
      const chosen = (): Terms | undefined => {
        const v = box(f, 'plan_id').value,
          kind = customKind(v);
        return kind ? readTerms(Object.fromEntries(new FormData(f)) as Values, kind) : plans.find(p => p.id === Number(v));
      };
      const tell = () => {
        for (const id of ['custom', 'custom-monthly']) $('#' + id, el).hidden = box(f, 'plan_id').value !== id;
        const p = chosen(),
          d = box(f, 'start_date').value,
          sum = $('#sum', el);
        $('#start-note', el).textContent = p?.kind === 'monthly' ? 'Interest is due on this date every month.' : 'Daily collection starts the next day.';
        if (!p) sum.textContent = 'Choose a loan amount.';
        else if (p.kind === 'monthly') {
          const { principal, monthly = 0 } = p;
          sum.textContent =
            principal > 0 && monthly > 0 && d
              ? `Give ${rs(principal)} in cash. Collect ${rs(monthly)} interest every month, first on ${dmy(addMonths(d, 1))}. To close the loan, the borrower returns ${rs(principal)} with that month’s interest, ${rs(principal + monthly)} in all.`
              : 'Fill in the amounts to see the monthly interest.';
        } else {
          const { principal, total = 0, days = 0 } = p;
          const ok = total > 0 && principal > 0 && days > 0 && days <= 1000 && d && principal <= total;
          sum.textContent = !ok
            ? 'Fill in the amounts to see the daily collection.'
            : total % (days * 100)
              ? `${rs(total)} does not divide into whole rupees over ${days} days.`
              : `Give ${rs(principal)} in cash. Collect ${rs(total / days)} a day from ${dm(addDays(d, 1))} to ${dmy(addDays(d, days))}, ${rs(total)} in all. Interest is ${rs(total - principal)}.`;
        }
      };
      f.addEventListener('input', tell);
      onSubmit(f, async v => {
        const body: Record<string, unknown> = { client_id, start_date: v.start_date, borrower_id: who?.id, agent_id: v.agent_id, cash_by: v.cash_by };
        const kind = customKind(v.plan_id);
        if (kind) Object.assign(body, readTerms(v, kind));
        else body.plan_id = v.plan_id;
        if (!who)
          body.borrower = {
            name: v.name,
            dob: v.dob,
            address: v.address,
            aadhaar: v.aadhaar,
            pan: v.pan,
            mobile: v.mobile,
            alt_mobile: v.alt_mobile,
            consent: v.consent === '1',
          };
        let r: NewLoanReply;
        try {
          r = await api('POST', '/loans', body);
        } catch (x) {
          const e = x as ApiError;
          // An agent without enough cash gets a popup, so the message is not missed below the form.
          if (e.field !== 'cash') throw e;
          sheet({ title: 'Not enough cash', body: html`<p>${e.message}</p>`, closeLabel: 'OK' });
          return;
        }
        go('#/borrowers/' + r.borrower_id);
        toast(who ? 'Loan saved.' : `Loan saved. Customer ID is ${customerId(r.borrower_id)}.`);
      });
    },
  };
}

// ---------- borrower list ----------

export async function borrowerList(query: URLSearchParams): Promise<View> {
  const q = query.get('q') || '';
  const { borrowers } = await api<BorrowersReply>('GET', '/borrowers?q=' + encodeURIComponent(q));
  const list = (rows: BorrowerListRow[]) =>
    rows.length
      ? html`<div class="scroll"><table class="people"><thead><tr>${isLender() ? html`<th>Customer ID</th>` : ''}<th>Name</th>${isLender() ? html`<th>Mobile</th><th>Agent</th><th>PAN</th><th>Aadhaar</th>` : ''}<th class="r">Left to pay</th><th class="r">Behind</th>${isLender() ? html`<th><span class="sr">Delete</span></th>` : ''}</tr></thead>
    <tbody>${rows.map(
      b => html`<tr>${isLender() ? html`<td class="nowrap">${customerId(b.id)}</td>` : ''}<td><a href="#/borrowers/${b.id}">${b.name}</a>${isLender() ? html`<small>${b.address}</small>` : html`<small>${customerId(b.id)}, ${b.mobile}</small><small>${b.address}</small>`}</td>
      ${isLender() ? html`<td>${b.mobile}</td><td>${b.agent}</td><td>${b.pan || ''}</td><td class="nowrap">XXXX ${b.aadhaar_last4}</td>` : ''}
      <td class="r">${b.balance ? rs(b.balance) : html`<span class="quiet">${b.paid_up ? 'Fully paid' : 'No loan'}</span>`}</td><td class="r">${b.behind ? html`<span class="late">${rs(b.behind)}</span>` : ''}</td>${isLender() ? html`<td class="r">${b.can_delete ? html`<button class="link" data-delete="${b.id}" data-name="${b.name}">Delete</button>` : ''}</td>` : ''}</tr>`,
    )}</tbody></table></div>`
      : html`<p class="quiet">${$maybe<HTMLInputElement>('#find')?.value ? 'Nobody matches. Try the Customer ID, part of the name or the mobile number.' : 'No borrowers yet. They are added when you save their first loan.'}</p>`;
  return {
    body: html`<header class="page"><h1>Borrowers</h1><div class="actions"><a class="btn main" href="#/loans/new">New loan</a></div></header>
      <div class="search"><label class="sr" for="find">Find a borrower</label><input id="find" type="search" value="${q}" placeholder="Customer ID, name, mobile or place"></div>
      <div id="list">${list(borrowers)}</div>`,
    mount: (el: HTMLElement) => {
      let timer: ReturnType<typeof setTimeout>,
        turn = 0;
      el.onclick = async e => {
        const d = near(e, '[data-delete]');
        if (d && (await deleteBorrower(Number(d.dataset.delete), d.dataset.name!))) {
          go(location.hash);
          toast(`${d.dataset.name} is deleted.`);
        }
      };
      $('#find', el).addEventListener('input', e => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const mine = ++turn;
          try {
            const r = await api<BorrowersReply>('GET', '/borrowers?q=' + encodeURIComponent((e.target as HTMLInputElement).value));
            if (mine === turn) fill($('#list', el), list(r.borrowers));
          } catch (x) {
            toast((x as Error).message);
          }
        }, 250);
      });
    },
  };
}

// ---------- own login ----------

export const passwordSheet = () =>
  sheet({
    title: 'Change your password',
    action: 'Change password',
    body: html`${field({ name: 'current', label: 'Current password', type: 'password', autocomplete: 'current-password' })}
    ${field({ name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password', hint: 'At least 8 characters.' })}`,
    run: v => api('POST', '/password', v),
  }).then(ok => ok && toast('Password changed. Other devices are logged out.'));

export async function logOut() {
  try {
    await api('POST', '/logout');
  } catch (e) {
    const x = e as ApiError;
    if (x.status !== 401) return toast(x.message);
  }
  localStorage.removeItem('me');
  location.hash = '#/';
  location.reload();
}
