// Small helpers shared by every screen.
import type { LoanView, MeReply, User } from '../lib/types.ts';

export class Safe {
  s: string;
  constructor(s: string) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const out = (v: unknown): string =>
  v instanceof Safe
    ? v.s
    : Array.isArray(v)
      ? v.map(out).join('')
      : v === null || v === undefined || v === false
        ? ''
        : String(v).replace(/[&<>"']/g, c => ESC[c]!);
// Everything put into a template is escaped unless it came from html`` itself.
export const html = (parts: TemplateStringsArray, ...vals: unknown[]) => new Safe(parts.reduce((s, p, i) => s + out(vals[i - 1]) + p));

// Puts markup on the page. It takes only what html`` made, so plain text can never get in unescaped.
export const fill = (el: Element, markup: Safe) => {
  el.innerHTML = markup.s;
};

// $ is for something the screen always has. $maybe is for something that may not be there.
export const $maybe = <T extends HTMLElement = HTMLElement>(sel: string, el: ParentNode = document) => el.querySelector<T>(sel);
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, el: ParentNode = document) => $maybe<T>(sel, el) as T;
export const $$ = <T extends HTMLElement = HTMLElement>(sel: string, el: ParentNode = document) => [...el.querySelectorAll<T>(sel)];
/** The thing that was clicked, or what it sits inside, when it matches. */
export const near = (e: Event, sel: string) => (e.target as Element).closest<HTMLElement>(sel);
/** A box in a form by its name. For radio buttons, `value` is the chosen one. */
export const box = (form: HTMLFormElement, name: string) => form.elements.namedItem(name) as HTMLInputElement;

export const rs = (p: number) => (p < 0 ? '−' : '') + '₹' + (Math.abs(p) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const asDate = (d: string) => new Date(d + 'T00:00:00Z');
const fmt = (o: Intl.DateTimeFormatOptions) => (d: string) => asDate(d).toLocaleDateString('en-IN', { timeZone: 'UTC', ...o });
export const dmy = fmt({ day: 'numeric', month: 'short', year: 'numeric' });
export const dm = fmt({ day: 'numeric', month: 'short' });
export const longDay = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
export const addDays = (d: string, n: number) => new Date(+asDate(d) + n * 86400000).toISOString().slice(0, 10);
// The next four mirror lib/money.ts, so the phone can work out a closing amount without signal.
export function addMonths(d: string, n: number) {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
}
const monthsDue = (start: string, day: string) => {
  let n = 0;
  while (addMonths(start, n + 1) <= day) n++;
  return n;
};
export const monthsBegun = (start: string, day: string) => {
  const n = monthsDue(start, day);
  return Math.max(1, addMonths(start, n) === day ? n : n + 1);
};
export const closingInterest = (loan: Pick<LoanView, 'start_date' | 'monthly' | 'interest_got'>, day: string) =>
  Math.max(0, monthsBegun(loan.start_date, day) * loan.monthly - loan.interest_got);
export const todayIST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
// Same rule as customerId in lib/api.ts.
export const customerId = (id: number) => 'C' + String(id).padStart(4, '0');
export const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');

export interface Trouble {
  error?: string;
  field?: string;
  borrower_id?: number;
}
export class ApiError extends Error {
  status: number;
  field?: string;
  data: Trouble;
  constructor(status: number, data: Trouble) {
    super(data.error || 'Something went wrong. Try again.');
    this.status = status;
    this.field = data.field;
    this.data = data;
  }
}
// status 0 means the server could not be reached.
export async function api<T = unknown>(method: string, path: string, body?: object): Promise<T> {
  let r: Response;
  try {
    r = await fetch('/api' + path, {
      method,
      signal: AbortSignal.timeout(15000),
      ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }),
    });
  } catch {
    throw new ApiError(0, { error: 'No connection. Check the internet and try again.' });
  }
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
export async function download(path: string, body: object) {
  let r: Response, data;
  try {
    r = await fetch('/api' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    });
    data = r.ok ? await r.blob() : await r.json();
  } catch {
    throw new ApiError(0, { error: 'The file did not arrive. Check the connection and try again.' });
  }
  if (!r.ok) {
    if (r.status === 401) dispatchEvent(new Event('logged-out'));
    throw new ApiError(r.status, data);
  }
  const a = document.createElement('a'),
    name = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '')?.[1] || 'download';
  a.href = URL.createObjectURL(data);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return name;
}

let toastTimer: ReturnType<typeof setTimeout>;
export function toast(message: string) {
  const t = $('#toast');
  // A toast must sit above an open dialog, so it moves into it.
  ($maybe('dialog[open]') || document.body).append(t);
  t.textContent = message;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 3800);
}

let fid = 0;
// Anything not named here is put on the box as it is, like max or autocomplete.
interface Field {
  name: string;
  label: string;
  type?: string;
  value?: string | number | null;
  hint?: string | Safe;
  prefix?: string;
  wide?: boolean;
  options?: (string | number)[][];
  [attribute: string]: unknown;
}
export function field({ name, label, type = 'text', value = '', hint, options, prefix, wide, ...rest }: Field) {
  const id = 'f' + ++fid;
  const attrs = Object.entries(rest)
    .filter(([, v]) => v !== undefined && v !== false)
    .map(([k, v]) => (v === true ? html` ${k}` : html` ${k}="${v}"`));
  const about = hint ? html` aria-describedby="${id}h"` : '';
  const input = options
    ? html`<select id="${id}" name="${name}"${attrs}${about}>${options.map(([v, t]) => html`<option value="${v}"${String(v) === String(value) ? html` selected` : ''}>${t}</option>`)}</select>`
    : type === 'textarea'
      ? html`<textarea id="${id}" name="${name}" rows="2"${attrs}${about}>${value}</textarea>`
      : html`<input id="${id}" name="${name}" type="${type}" value="${value}"${attrs}${about}>`;
  return html`<div class="field${wide ? ' wide' : ''}"><label for="${id}">${label}</label>
    ${prefix ? html`<span class="prefixed"><span aria-hidden="true">${prefix}</span>${input}</span>` : input}
    ${hint ? html`<small id="${id}h">${hint}</small>` : ''}</div>`;
}

export function showError(form: HTMLFormElement, e: Error | null) {
  $$('.error', form).forEach(x => x.remove());
  $$('[aria-invalid]', form).forEach(x => x.removeAttribute('aria-invalid'));
  if (!e) return;
  const p = document.createElement('p');
  p.className = 'error';
  p.setAttribute('role', 'alert');
  p.textContent = e.message;
  const known = e instanceof ApiError ? e : null;
  if (known?.data.borrower_id) {
    const a = document.createElement('a');
    a.href = '#/borrowers/' + known.data.borrower_id;
    a.textContent = 'Open their page';
    p.append(' ', a);
  }
  // A name shared by several radio buttons gives a list. The message then goes beside the first one.
  const found = known?.field ? form.elements.namedItem(known.field) : null;
  const input = (found instanceof RadioNodeList ? found[0] : found) as HTMLElement | null | undefined;
  const place = input?.closest('.field, .plans, .tick');
  if (input && place) {
    if (found === input) input.setAttribute('aria-invalid', 'true');
    place.append(p);
    input.focus();
  } else $('.actions', form).before(p);
}

// Runs fn on submit, locks the button while it works, and shows errors beside the right field.
export type Values = Record<string, string>;
export function onSubmit(form: HTMLFormElement, fn: (data: Values, form: HTMLFormElement) => unknown) {
  form.noValidate = true;
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const btn = $<HTMLButtonElement>('button[type=submit], button:not([type])', form);
    if (btn.disabled) return;
    showError(form, null);
    btn.disabled = true;
    try {
      await fn(Object.fromEntries(new FormData(form)) as Values, form);
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      if (form.isConnected) showError(form, e as Error);
    } finally {
      btn.disabled = false;
    }
  });
}

// Opens a dialog with a small form. Resolves once `run` succeeds, or with null when closed.
interface Sheet<T> {
  title: string;
  body?: Safe | string;
  action?: string;
  danger?: boolean;
  closeLabel?: string;
  run?: (data: Values, form: HTMLFormElement) => T | Promise<T>;
  mount?: (d: HTMLDialogElement) => void;
}
export function sheet<T = unknown>({ title, body = '', action, danger, run, mount, closeLabel = 'Close' }: Sheet<T>): Promise<T | true | null> {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.setAttribute('aria-label', title);
    fill(
      d,
      html`<form><h2>${title}</h2>${body}
      <div class="actions">${action ? html`<button type="submit" class="btn ${danger ? 'danger' : 'main'}">${action}</button>` : ''}
      <button type="button" class="btn" data-close>${closeLabel}</button></div></form>`,
    );
    document.body.append(d);
    let result: T | true | null = null;
    d.addEventListener('close', () => {
      const t = $('#toast');
      if (d.contains(t)) document.body.append(t);
      d.remove();
      resolve(result);
    });
    d.addEventListener('click', e => {
      if (e.target === d || near(e, '[data-close]')) d.close();
    });
    onSubmit($<HTMLFormElement>('form', d), async (data, form) => {
      result = (await run?.(data, form)) ?? true;
      d.close();
    });
    mount?.(d);
    d.showModal();
  });
}

// Typed rupees to paise. Commas and spaces are fine, anything else is left for the server to refuse.
export const paise = (s: unknown) => {
  const t = String(s ?? '').replace(/[,\s₹]/g, '');
  return /^\d{1,9}$/.test(t) ? Number(t) * 100 : NaN;
};
export function needRupees(v: unknown, fieldName = 'amount') {
  const p = paise(v);
  if (!(p > 0)) throw new ApiError(400, { error: 'Enter the amount in whole rupees.', field: fieldName });
  return p;
}

// Shown at the bottom of every screen.
export const credit = html`<footer class="credit">Developed by <a href="tel:+919028422766" aria-label="Call Manish Baldawa on 9028422766">Manish Baldawa, 9028422766</a></footer>`;

// Who is using the app. Every screen is drawn after this is loaded, so `me` is there. `user` is empty only on the login and setup screens.
export type Me = MeReply & { user: User };
export const session = { me: null } as unknown as { me: Me };

/** What a screen gives back: its markup, and what to do once that is on the page. */
export interface View {
  body: Safe;
  mount?: (el: HTMLElement) => void;
}
// A page gets the numbers in its address first, then the part after "?".
export type Page = [path: RegExp, page: (...args: any[]) => Promise<View>, tab: string];
export const go = (hash: string) => {
  if (location.hash === hash) dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = hash;
};
