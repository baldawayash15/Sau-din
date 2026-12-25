// Small helpers shared by every screen.

class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const out = v => v instanceof Safe ? v.s : Array.isArray(v) ? v.map(out).join('')
  : v === null || v === undefined || v === false ? '' : String(v).replace(/[&<>"']/g, c => ESC[c]);
// Everything put into a template is escaped unless it came from html`` itself.
export const html = (parts, ...vals) => new Safe(parts.reduce((s, p, i) => s + out(vals[i - 1]) + p));

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

export const rs = p => (p < 0 ? '−' : '') + '₹' + (Math.abs(p) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const asDate = d => new Date(d + 'T00:00:00Z');
const fmt = o => d => asDate(d).toLocaleDateString('en-IN', { timeZone: 'UTC', ...o });
export const dmy = fmt({ day: 'numeric', month: 'short', year: 'numeric' });
export const dm = fmt({ day: 'numeric', month: 'short' });
export const longDay = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
export const addDays = (d, n) => new Date(+asDate(d) + n * 86400000).toISOString().slice(0, 10);
// The next four mirror lib/money.js, so the phone can work out a closing amount without signal.
export function addMonths(d, n) {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
}
const monthsDue = (start, day) => { let n = 0; while (addMonths(start, n + 1) <= day) n++; return n; };
export const monthsBegun = (start, day) => { const n = monthsDue(start, day); return Math.max(1, addMonths(start, n) === day ? n : n + 1); };
export const closingInterest = (loan, day) => Math.max(0, monthsBegun(loan.start_date, day) * loan.monthly - loan.interest_got);
export const todayIST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
// Same rule as customerId in lib/api.js.
export const customerId = id => 'C' + String(id).padStart(4, '0');
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');

export class ApiError extends Error {
  constructor(status, data) { super(data.error || 'Something went wrong. Try again.'); this.status = status; this.field = data.field; this.data = data; }
}
// status 0 means the server could not be reached.
export async function api(method, path, body) {
  let r;
  try {
    r = await fetch('/api' + path, {
      method, signal: AbortSignal.timeout(15000),
      ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }),
    });
  } catch { throw new ApiError(0, { error: 'No connection. Check the internet and try again.' }); }
  const isJson = /json/.test(r.headers.get('content-type') || '');
  // A tunnel or proxy error page means our server did not answer.
  if (!isJson) throw new ApiError(0, { error: 'The office server is not answering. Try again in a minute.' });
  const data = await r.json();
  if (!r.ok) {
    if (r.status === 401 && path !== '/login') dispatchEvent(new Event('logged-out'));
    throw new ApiError(r.status, data);
  }
  return data;
}

// Asks the server for a file and saves it through the browser.
export async function download(path, body) {
  let r, data;
  try {
    r = await fetch('/api' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(300000) });
    data = r.ok ? await r.blob() : await r.json();
  } catch { throw new ApiError(0, { error: 'The file did not arrive. Check the connection and try again.' }); }
  if (!r.ok) { if (r.status === 401) dispatchEvent(new Event('logged-out')); throw new ApiError(r.status, data); }
  const a = document.createElement('a'), name = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '')?.[1] || 'download';
  a.href = URL.createObjectURL(data); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return name;
}

let toastTimer;
export function toast(message) {
  const t = $('#toast');
  // A toast must sit above an open dialog, so it moves into it.
  ($('dialog[open]') || document.body).append(t);
  t.textContent = message; t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 3800);
}

let fid = 0;
export function field({ name, label, type = 'text', value = '', hint, options, prefix, wide, ...rest }) {
  const id = 'f' + ++fid;
  const attrs = Object.entries(rest).filter(([, v]) => v !== undefined && v !== false)
    .map(([k, v]) => v === true ? html` ${k}` : html` ${k}="${v}"`);
  const about = hint ? html` aria-describedby="${id}h"` : '';
  const input = options
    ? html`<select id="${id}" name="${name}"${attrs}${about}>${options.map(([v, t]) => html`<option value="${v}"${String(v) === String(value) ? html` selected` : ''}>${t}</option>`)}</select>`
    : type === 'textarea' ? html`<textarea id="${id}" name="${name}" rows="2"${attrs}${about}>${value}</textarea>`
    : html`<input id="${id}" name="${name}" type="${type}" value="${value}"${attrs}${about}>`;
  return html`<div class="field${wide ? ' wide' : ''}"><label for="${id}">${label}</label>
    ${prefix ? html`<span class="prefixed"><span aria-hidden="true">${prefix}</span>${input}</span>` : input}
    ${hint ? html`<small id="${id}h">${hint}</small>` : ''}</div>`;
}

export function showError(form, e) {
  $$('.error', form).forEach(x => x.remove());
  $$('[aria-invalid]', form).forEach(x => x.removeAttribute('aria-invalid'));
  if (!e) return;
  const p = document.createElement('p');
  p.className = 'error'; p.setAttribute('role', 'alert'); p.textContent = e.message;
  if (e.data?.borrower_id) {
    const a = document.createElement('a');
    a.href = '#/borrowers/' + e.data.borrower_id; a.textContent = 'Open their page';
    p.append(' ', a);
  }
  const input = e.field && form.elements[e.field];
  const box = input && (input.closest ? input : input[0])?.closest('.field, .plans, .tick');
  if (box) {
    if (input.setAttribute) input.setAttribute('aria-invalid', 'true');
    box.append(p);
    (input.focus ? input : input[0]).focus();
  } else $('.actions', form).before(p);
}

// Runs fn on submit, locks the button while it works, and shows errors beside the right field.
export function onSubmit(form, fn) {
  form.noValidate = true;
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const btn = $('button[type=submit], button:not([type])', form);
    if (btn.disabled) return;
    showError(form, null);
    btn.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form)), form); }
    catch (e) { if (!(e instanceof ApiError)) console.error(e); if (form.isConnected) showError(form, e); }
    finally { btn.disabled = false; }
  });
}

// Opens a dialog with a small form. Resolves once `run` succeeds, or with null when closed.
export function sheet({ title, body = '', action, danger, run = () => true, mount, closeLabel = 'Close' }) {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.setAttribute('aria-label', title);
    d.innerHTML = html`<form><h2>${title}</h2>${body}
      <div class="actions">${action ? html`<button type="submit" class="btn ${danger ? 'danger' : 'main'}">${action}</button>` : ''}
      <button type="button" class="btn" data-close>${closeLabel}</button></div></form>`;
    document.body.append(d);
    let result = null;
    d.addEventListener('close', () => { const t = $('#toast'); if (d.contains(t)) document.body.append(t); d.remove(); resolve(result); });
    d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
    onSubmit($('form', d), async (data, form) => { result = (await run(data, form)) ?? true; d.close(); });
    mount?.(d);
    d.showModal();
  });
}

// Typed rupees to paise. Commas and spaces are fine, anything else is left for the server to refuse.
export const paise = s => {
  const t = String(s ?? '').replace(/[,\s₹]/g, '');
  return /^\d{1,9}$/.test(t) ? Number(t) * 100 : NaN;
};
export function needRupees(v, fieldName = 'amount') {
  const p = paise(v);
  if (!(p > 0)) throw new ApiError(400, { error: 'Enter the amount in whole rupees.', field: fieldName });
  return p;
}

// Shown at the bottom of every screen.
export const credit = html`<footer class="credit">Developed by <a href="tel:+919028422766" aria-label="Call Manish Baldawa on 9028422766">Manish Baldawa, 9028422766</a></footer>`;

export const session = { me: null };
export const go = hash => { if (location.hash === hash) dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = hash; };
