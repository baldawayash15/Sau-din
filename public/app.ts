import { $, $$, box, fill, html, api, ApiError, field, onSubmit, session, go, toast, credit, type Me, type Page, type Safe } from './ui.js';
import * as office from './office.js';
import * as agent from './agent.js';

const root = $('#app');
// The Android app adds this to the browser name. Its native side answers saudin: links.
const inApp = /\bSauDinApp\//.test(navigator.userAgent);
const changeAddress = () => (inApp ? html`<p class="note"><a href="saudin:address">Change web address</a></p>` : '');
const remember = (me: Me | null) => {
  try {
    me ? localStorage.setItem('me', JSON.stringify(me)) : localStorage.removeItem('me');
  } catch {}
};
const recall = (): Me | null => {
  try {
    return JSON.parse(localStorage.getItem('me') ?? 'null');
  } catch {
    return null;
  }
};

/** One half of the app: the office, or the agent’s phone. */
interface Side {
  frame(me: Me): Safe;
  routes: Page[];
  start?(): void;
}

async function boot() {
  try {
    session.me = await api<Me>('GET', '/me');
    if (session.me.user?.role === 'agent') remember(session.me);
    else remember(null);
  } catch (x) {
    const e = x as ApiError,
      saved = recall();
    if (e.status === 0 && saved) session.me = saved;
    else {
      fill(
        root,
        html`<main class="cover"><div class="label"><h1>Cannot reach the office</h1><p>${e.message}</p>
        <div class="actions"><button class="btn main" id="again">Try again</button></div>${changeAddress()}</div>${credit}</main>`,
      );
      $('#again').onclick = boot;
      return;
    }
  }
  const { user } = session.me;
  document.title = session.me.business;
  if (!user) {
    session.me.needs_setup ? setupScreen() : loginScreen();
    return;
  }
  if (/^#\/setup/.test(location.hash)) history.replaceState(null, '', '#/');
  const side: Side = user.role === 'lender' ? office : agent;
  fill(root, side.frame(session.me));
  side.start?.();
  route = router(side);
  route();
}

let route = () => {};
addEventListener('hashchange', () => route());
addEventListener('logged-out', () => {
  if (session.me?.user) {
    session.me = null as unknown as Me;
    boot();
  }
});

function router(side: Side) {
  let turn = 0;
  return async () => {
    const mine = ++turn;
    const path = location.hash.replace(/^#/, '').split('?')[0] || '/';
    const query = new URLSearchParams(location.hash.split('?')[1] || '');
    const main = $('#main');
    const hit = side.routes.map(([re, fn, tab]) => ({ m: re.exec(path), fn, tab })).find(r => r.m);
    if (!hit) return go('#/');
    $$('nav a').forEach(a => (a.getAttribute('href') === '#' + hit.tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
    main.setAttribute('aria-busy', 'true');
    try {
      const view = await hit.fn(...hit.m!.slice(1), query);
      if (mine !== turn) return;
      main.onclick = null;
      fill(main, view.body);
      if (view.mount) view.mount(main);
    } catch (x) {
      const e = x as Error & { status?: number };
      if (mine !== turn) return;
      if (!(e instanceof ApiError)) console.error(e);
      if (e.status === 401) return;
      fill(
        main,
        html`<div class="empty"><h1>${e.status === 0 ? 'No connection' : 'This page did not open'}</h1>
        <p>${e instanceof ApiError ? e.message : 'Something went wrong. Try again.'}</p>
        <div class="actions"><button class="btn main" id="again">Try again</button></div></div>`,
      );
      $('#again').onclick = () => route();
    } finally {
      if (mine === turn) main.removeAttribute('aria-busy');
    }
    scrollTo(0, 0);
  };
}

const cover = (title: string, body: Safe) => {
  fill(root, html`<main class="cover"><form class="label"><h1>${title}</h1>${body}</form>${credit}</main>`);
  return $<HTMLFormElement>('form', root);
};

// Cloudflare's bot check. It adds its answer to the form as the hidden field cf-turnstile-response.
interface TurnstileApi {
  render(el: HTMLElement, options: { sitekey: string; theme: 'light'; size: 'flexible' | 'compact' }): string;
  reset(id: string): void;
}
declare const turnstile: TurnstileApi;
let turnstileScript: Promise<void> | null = null;
function loadTurnstile() {
  return (turnstileScript ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.onload = () => resolve();
    s.onerror = () => {
      turnstileScript = null;
      s.remove();
      reject(new Error('Turnstile did not load.'));
    };
    document.head.append(s);
  }));
}
/** Shows the check in `el`. The returned function starts it again, because each answer works only once. */
function botCheck(el: HTMLElement, sitekey: string) {
  let id: string | undefined;
  loadTurnstile().then(
    () => {
      // The wide box needs 300px, which small phones do not have.
      if (el.isConnected) id = turnstile.render(el, { sitekey, theme: 'light', size: el.clientWidth < 300 ? 'compact' : 'flexible' });
    },
    () => fill(el, html`<p class="note" role="alert">The security check did not load. Check the internet and reload the page.</p>`),
  );
  return () => {
    if (id !== undefined) turnstile.reset(id);
  };
}

function loginScreen() {
  const { business, demo, turnstile: sitekey } = session.me;
  const f = cover(
    business,
    html`
    ${field({ name: 'login_id', label: 'Login ID', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })}
    ${field({ name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' })}
    ${sitekey ? html`<div id="bot-check"></div>` : ''}
    <div class="actions"><button class="btn main">Log in</button></div>
    ${demo ? html`<p class="note">Demo data. Log in as <b>lender</b> to see the office, or <b>ravi</b> to see an agent’s phone. The password for both is <b>demo1234</b>.</p>` : ''}${changeAddress()}`,
  );
  const checkAgain = sitekey ? botCheck($('#bot-check', f), sitekey) : () => {};
  onSubmit(f, async d => {
    try {
      await api('POST', '/login', d);
    } catch (e) {
      checkAgain();
      throw e;
    }
    history.replaceState(null, '', '#/');
    await boot();
  });
  box(f, 'login_id').focus();
}

function setupScreen() {
  const code = /^#\/setup\/(\w+)/.exec(location.hash)?.[1] || '';
  const f = cover(
    'Set up your loan book',
    html`
    ${field({ name: 'code', label: 'Setup code', value: code, hint: 'Shown in the server window when it started.', autocomplete: 'off' })}
    ${field({ name: 'business', label: 'Business name', hint: 'Agents see this on their login screen.' })}
    ${field({ name: 'name', label: 'Your name', autocomplete: 'name' })}
    ${field({ name: 'login_id', label: 'Choose a login ID', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })}
    ${field({ name: 'password', label: 'Choose a password', type: 'password', hint: 'At least 8 characters. You see every record, so make it hard to guess.', autocomplete: 'new-password' })}
    <div class="actions"><button class="btn main">Create lender login</button></div>`,
  );
  onSubmit(f, async d => {
    await api('POST', '/setup', d);
    history.replaceState(null, '', '#/agents');
    await boot();
    toast('Your login is ready. Add your first agent.');
  });
}

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
