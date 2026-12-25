// The lender's dashboard: where the money is, how it moves, and which agents and loans stand out.
import type { AgentsReply, DashboardAgent, DashboardLoan, DashboardReply, Period, Step } from '../lib/types.ts';
import { $, $maybe, near, fill, html, rs, dmy, dm, todayIST, addDays, plural, customerId, api, ApiError, field, onSubmit, go, Safe, type View } from './ui.js';

const STATES = { ontime: 'On time', behind: 'Behind', paid: 'Fully paid' };
const TYPES = { daily: 'Daily', monthly: 'Monthly interest' };
const PER = { day: 'Each day', week: 'Each week', month: 'Each month', year: 'Each year' };
// Short amounts for chart scales: 50K, 2.5L (lakh), 1.2Cr (crore).
const short = (p: number) => {
  const r = p / 100,
    [n, unit]: [number, string] = r >= 1e7 ? [r / 1e7, 'Cr'] : r >= 1e5 ? [r / 1e5, 'L'] : r >= 1e3 ? [r / 1e3, 'K'] : [r, ''];
  return '₹' + +n.toFixed(2) + unit;
};
const part = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);
const span = (p: Period) => (p.from === p.to ? dmy(p.from) : `${dm(p.from)} to ${dmy(p.to)}`);

// ---------- charts ----------

const H = 230,
  TOP = 14,
  BOTTOM = 28,
  LEFT = 58,
  RIGHT = 10;

type Money = Exclude<keyof Period, 'from' | 'to'>;
type Part = [key: Money, label: string, color: string];
interface Chart {
  title: string;
  about: string;
  step: Step;
  line?: boolean;
  parts: Part[];
}

// Round steps for the scale, so it reads 0, 50K, 1L and not 0, 47K, 94K.
function scale(max: number) {
  if (!max) return { top: 100, ticks: [0] };
  const rough = max / 4,
    ten = 10 ** Math.floor(Math.log10(rough)),
    step = [1, 2, 2.5, 5, 10].find(k => k * ten >= rough)! * ten;
  const ticks: number[] = [];
  for (let v = 0; ; v += step) {
    ticks.push(v);
    if (v >= max) return { top: v, ticks };
  }
}

// A column with a rounded top and a square foot.
const column = (x: number, y: number, w: number, h: number, cls: string) => {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return html`<path class="${cls}" d="M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z"/>`;
};

function draw(series: Period[], chart: Chart, width: number, on: number) {
  const { top, ticks } = scale(Math.max(...series.flatMap(p => chart.parts.map(([k]) => p[k]))));
  const plot = width - LEFT - RIGHT,
    slot = plot / series.length,
    foot = H - BOTTOM;
  const y = (v: number) => TOP + (foot - TOP) * (1 - v / top),
    mid = (i: number) => LEFT + slot * (i + 0.5);
  const every = Math.ceil(series.length / Math.max(1, Math.floor(plot / 74)));
  const gap = 2,
    count = chart.parts.length,
    w = Math.max(1, Math.min(24, (slot * 0.72 - gap * (count - 1)) / count));
  const name = (p: Period) => (chart.step === 'year' ? p.from.slice(0, 4) : chart.step === 'month' ? dmy(p.from).replace(/^\d+ /, '') : dm(p.from));
  const last = series.length - 1;
  return html`<svg viewBox="0 0 ${width} ${H}" height="${H}" aria-hidden="true">
    ${on >= 0 && !chart.line ? html`<rect class="band" x="${LEFT + slot * on}" y="${TOP}" width="${slot}" height="${foot - TOP}"/>` : ''}
    ${ticks.map(v => html`<line class="axis" x1="${LEFT}" x2="${width - RIGHT}" y1="${y(v)}" y2="${y(v)}"/><text x="${LEFT - 8}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`)}
    ${series.map((p, i) => (i % every ? '' : html`<text x="${mid(i)}" y="${H - 8}" text-anchor="middle">${name(p)}</text>`))}
    ${
      chart.line
        ? html`
      <path class="wash" d="M${mid(0)},${foot}${series.map((p, i) => `L${mid(i)},${y(p.out)}`).join('')}L${mid(last)},${foot}Z"/>
      ${on >= 0 ? html`<line class="cross" x1="${mid(on)}" x2="${mid(on)}" y1="${TOP}" y2="${foot}"/>` : ''}
      <path class="line" d="${series.map((p, i) => `${i ? 'L' : 'M'}${mid(i)},${y(p.out)}`).join('')}"/>
      <circle class="dot" cx="${mid(on >= 0 ? on : last)}" cy="${y(series[on >= 0 ? on : last]!.out)}" r="5"/>`
        : series.map((p, i) =>
            chart.parts.map(([k, , cls], j) => column(mid(i) - (w * count + gap * (count - 1)) / 2 + j * (w + gap), y(p[k]), w, foot - y(p[k]), cls)),
          )
    }
  </svg>`;
}

// Draws into `box` at its real width, and shows the figures for the place under the mouse, finger or arrow keys.
function chartInto(box: HTMLElement, series: Period[], chart: Chart) {
  let on = -1,
    width = 0;
  const show = (i: number) => {
    on = i;
    const at = series[on];
    fill(
      box,
      html`${draw(series, chart, width, on)}<div role="status">${!at ? '' : html`<div class="tip"><b>${span(at)}</b>${chart.parts.map(([k, label, cls]) => html`<span><i class="${cls}"></i><b>${rs(at[k])}</b> ${label}</span>`)}</div>`}</div>`,
    );
    const tip = $maybe('.tip', box);
    if (!tip) return;
    const x = LEFT + ((width - LEFT - RIGHT) / series.length) * (on + 0.5),
      room = width - tip.offsetWidth;
    tip.style.left = Math.max(0, Math.min(room, x > width / 2 ? x - tip.offsetWidth - 14 : x + 14)) + 'px';
  };
  const under = (e: PointerEvent) => {
    const i = Math.floor((e.clientX - box.getBoundingClientRect().left - LEFT) / ((width - LEFT - RIGHT) / series.length));
    const next = Math.max(0, Math.min(series.length - 1, i));
    if (next !== on) show(next);
  };
  box.onpointermove = box.onpointerdown = under;
  box.onpointerleave = box.onblur = () => show(-1);
  box.onkeydown = e => {
    const last = series.length - 1;
    const moves: Record<string, number> = {
        ArrowLeft: on < 0 ? last : Math.max(0, on - 1),
        ArrowRight: Math.min(last, on + 1),
        Home: 0,
        End: last,
        Escape: -1,
      },
      next = moves[e.key];
    if (next === undefined) return;
    e.preventDefault();
    show(next);
  };
  new ResizeObserver(() => {
    if (box.clientWidth && box.clientWidth !== width) {
      width = box.clientWidth;
      show(on);
    }
  }).observe(box);
}

const keys = (parts: Part[]) => html`<p class="keys">${parts.map(([, label, cls]) => html`<span><i class="${cls}"></i>${label}</span>`)}</p>`;
const chartPanel = (id: string, chart: Chart, series: Period[]) => html`<section class="panel"><h2>${chart.title}</h2><p class="quiet">${chart.about}</p>
  ${chart.parts.length > 1 ? keys(chart.parts) : ''}
  <div class="chart" id="${id}" tabindex="0" role="group" aria-label="${chart.title}. Use the left and right arrow keys to read each amount."></div>
  <details><summary>Show as a table</summary><div class="scroll"><table><thead><tr><th>Dates</th>${chart.parts.map(([, label]) => html`<th class="r">${label}</th>`)}</tr></thead>
    <tbody>${series.map(p => html`<tr><td>${span(p)}</td>${chart.parts.map(([k]) => html`<td class="r">${rs(p[k])}</td>`)}</tr>`)}</tbody></table></div></details></section>`;

// ---------- tables that sort ----------

// cols: [key, heading, show(row), is it an amount or date?]. Amounts start with the largest, names with A.
type Column<T> = [key: keyof T & string, heading: string, show: (row: T) => unknown, big?: 'r' | 'date'];
function sortTable<T extends object>(box: HTMLElement, rows: T[], cols: Column<T>[], by: keyof T & string, limit = Infinity) {
  let down = true,
    all = false;
  const paint = () => {
    const sorted = [...rows].sort(
      (a, b) => (typeof a[by] === 'number' ? Number(a[by]) - Number(b[by]) : String(a[by]).localeCompare(String(b[by]), 'en-IN')) * (down ? -1 : 1),
    );
    const shown = all ? sorted : sorted.slice(0, limit);
    fill(
      box,
      html`<div class="scroll"><table><thead><tr>${cols.map(([k, label, , big]) => html`<th class="${big === 'r' ? 'r' : ''}" ${k === by ? html`aria-sort="${down ? 'descending' : 'ascending'}"` : ''}><button type="button" class="sort" data-sort="${k}">${label}${k === by ? (down ? ' ↓' : ' ↑') : ''}</button></th>`)}</tr></thead>
      <tbody>${shown.map(r => html`<tr>${cols.map(([, , cell, big]) => html`<td class="${big === 'r' ? 'r' : ''}">${cell(r)}</td>`)}</tr>`)}</tbody></table></div>
      ${sorted.length > shown.length ? html`<div class="actions"><button type="button" class="btn" data-all>Show all ${sorted.length} loans</button></div>` : ''}`,
    );
  };
  box.onclick = e => {
    const t = near(e, '[data-sort],[data-all]');
    if (!t) return;
    if (t.dataset.sort) {
      const k = t.dataset.sort as keyof T & string;
      down = k === by ? !down : !!cols.find(c => c[0] === k)?.[3];
      by = k;
    } else all = true;
    paint();
    $(`[data-sort="${by}"]`, box).focus({ preventScroll: true });
  };
  paint();
}

// ---------- the page ----------

const late = (p: number) => (p ? html`<span class="late">${rs(p)}</span>` : 'None');
const compare = (now: number, before: number) => {
  if (!before) return '';
  const up = Math.round(((now - before) / before) * 100);
  return up ? `${up > 0 ? '↑' : '↓'} ${Math.abs(up)}% from the same number of days before` : 'Same as the days before';
};
const tile = (label: string, value: string, ...notes: (string | null)[]) =>
  html`<div class="tile"><dt>${label}</dt><dd>${value}${notes.filter(Boolean).map(n => html`<small>${n}</small>`)}</dd></div>`;

// Plain sentences worth knowing, left out when there is nothing to say.
function points({ now, agents, loans, period }: DashboardReply): Safe[] {
  const most = <K extends string, T extends Record<K, number>>(rows: T[], k: K) => rows.reduce<T | null>((a, b) => (b[k] > (a?.[k] || 0) ? b : a), null);
  const earner = most(agents, 'interest'),
    slow = most(agents, 'behind'),
    worst = most(loans, 'behind');
  return [
    agents.length > 1 &&
      earner &&
      html`<b>${earner.name}</b> brought in the most interest in these dates: ${rs(earner.interest)}, ${part(earner.interest, period.interest)}% of the total.`,
    agents.length > 1 &&
      slow &&
      html`<b>${slow.name}</b>’s borrowers are the furthest behind: ${rs(slow.behind)}, ${part(slow.behind, now.behind)}% of all late money.`,
    worst && html`The loan furthest behind is <a href="#/borrowers/${worst.borrower_id}">${worst.borrower}</a>: ${rs(worst.behind)} late.`,
    now.to_collect > now.out &&
      html`If every running loan is paid as agreed, ${rs(now.to_collect - now.out)} more interest is still to come${loans.some(l => l.kind === 'monthly' && l.state !== 'paid') ? ', not counting future months of monthly loans' : ''}.`,
  ].filter(x => x instanceof Safe);
}

type Measure = 'interest' | 'collected' | 'lent' | 'out' | 'behind';
const MEASURES: Record<Measure, [string, string]> = {
  interest: ['Interest earned in these dates', 'c-got'],
  collected: ['Collected in these dates', 'c-got'],
  lent: ['Cash lent in these dates', 'c-lent'],
  out: ['Lent money still out today', 'c-lent'],
  behind: ['Behind today', 'c-late'],
};
function agentBars(box: HTMLElement, agents: DashboardAgent[], k: Measure) {
  const rows = [...agents].sort((a, b) => b[k] - a[k]),
    max = rows[0]?.[k] || 0;
  fill(
    box,
    html`${rows.map(a => html`<a href="#/agents/${a.id}"><span>${a.name}</span><span><i class="${MEASURES[k][1]}" style="width:calc((100% - 6.5rem) * ${max ? a[k] / max : 0})"></i><b>${rs(a[k])}</b></span></a>`)}`,
  );
}

export async function dashboardPage(query: URLSearchParams): Promise<View> {
  const t = todayIST();
  const f = {
    from: query.get('from') || addDays(t, -89),
    to: query.get('to') || t,
    agent: query.get('agent') || '',
    kind: query.get('kind') || '',
    state: query.get('state') || '',
  };
  const [{ agents }, d] = await Promise.all([api<AgentsReply>('GET', '/agents'), api<DashboardReply>('GET', '/dashboard?' + new URLSearchParams(f))]);
  const { now, period, before, series } = d;
  const link = (from: string, word: string) =>
    html`<a class="pick" ${f.from === from && f.to === t ? html`aria-current="true"` : ''} href="#/dashboard?${new URLSearchParams({ ...f, from, to: t })}">${word}</a>`;
  const charts: Record<'flow' | 'out' | 'earned', Chart> = {
    flow: {
      title: 'Cash lent and collected',
      about: `${PER[d.step]}. Collected includes interest.`,
      step: d.step,
      parts: [
        ['lent', 'Cash lent', 'c-lent'],
        ['collected', 'Collected', 'c-got'],
      ],
    },
    out: {
      title: 'Lent money still out',
      about: 'Your money with borrowers at the end of each point, without interest.',
      step: d.step,
      line: true,
      parts: [['out', 'Still out', 'c-lent']],
    },
    earned: { title: 'Interest earned', about: `${PER[d.step]}, from the money collected.`, step: d.step, parts: [['interest', 'Interest', 'c-got']] },
  };
  const where: [string, number, string][] = [
    ['Received back', now.back, 'c-got'],
    ['Out, paying on time', now.out - now.out_behind, 'c-lent'],
    ['Out, borrower is behind', now.out_behind, 'c-late'],
  ];
  const told = points(d);
  return {
    body: html`<div class="dash"><header class="page"><h1>Dashboard</h1><div class="actions"><button class="btn" id="print">Print</button></div></header>
      <form class="filter"><div class="grid">
        ${field({ name: 'from', label: 'From', type: 'date', value: d.from, max: t })}${field({ name: 'to', label: 'To', type: 'date', value: d.to, max: t })}
        ${field({ name: 'agent', label: 'Agent', value: f.agent, options: [['', 'All agents'], ...agents.map(a => [a.id, a.name])] })}
        ${field({ name: 'kind', label: 'Loan type', value: f.kind, options: [['', 'All types'], ...Object.entries(TYPES)] })}
        ${field({ name: 'state', label: 'Loans', value: f.state, options: [['', 'All loans'], ...Object.entries(STATES)] })}
        <div class="actions"><button class="btn main">Show</button></div></div>
        <div class="picks">${link(addDays(t, -6), 'Last 7 days')}${link(addDays(t, -29), 'Last 30 days')}${link(addDays(t, -89), 'Last 90 days')}${link(t.slice(0, 5) + '01-01', 'This year')}${link('all', 'All time')}</div></form>
      ${
        now.loans
          ? html`
      <section class="panel"><h2>Total investment, till today</h2>
        <p class="headline"><b>${rs(now.lent)}</b> lent in ${plural(now.loans, 'loan')}</p>
        <div class="split" role="img" aria-label="${where.map(([w, v]) => `${w} ${rs(v)}, ${part(v, now.lent)}%`).join('. ')}">${where.map(([, v, cls]) => (v ? html`<i class="${cls}" style="flex:${v} 1 0"></i>` : ''))}</div>
        <p class="keys">${where.map(([w, v, cls]) => html`<span><i class="${cls}"></i><span>${w} <b>${rs(v)}</b> (${part(v, now.lent)}%)</span></span>`)}</p>
        <p class="quiet">The From and To dates do not change this part. The other filters do.</p></section>
      <dl class="tiles">
        ${tile('Lent money still out', rs(now.out), plural(now.running, 'running loan'))}
        ${tile('Left to collect', rs(now.to_collect), 'with interest')}
        ${tile('Interest earned so far', rs(now.interest), `${rs(Math.round((now.interest / now.lent) * 10000))} for every ₹100 lent`)}
        ${tile('Behind today', now.behind ? rs(now.behind) : 'None', now.behind_count ? plural(now.behind_count, 'loan') + ' behind' : '')}</dl>
      ${told.length ? html`<section class="panel"><h2>Worth knowing</h2><ul class="points">${told.map(p => html`<li>${p}</li>`)}</ul></section>` : ''}
      <section><h2>${dmy(d.from)} to ${dmy(d.to)}</h2><dl class="tiles">
        ${tile('Cash lent', rs(period.lent), plural(period.loans, 'new loan'), before && compare(period.lent, before.lent))}
        ${tile('Collected', rs(period.collected), `${rs(period.principal)} of it is lent amount`, before && compare(period.collected, before.collected))}
        ${tile('Interest earned', rs(period.interest), before && compare(period.interest, before.interest))}</dl></section>
      ${chartPanel('flow', charts.flow, series)}
      <div class="two">${chartPanel('out', charts.out, series)}${chartPanel('earned', charts.earned, series)}</div>
      <section class="panel"><div class="row-head"><h2>Compare agents</h2>${field({ name: 'measure', label: 'Show', options: Object.entries(MEASURES).map(([k, [w]]) => [k, w]) })}</div>
        <div class="hbars"></div><p class="quiet">Each loan counts under the agent who looks after the borrower now.</p></section>
      <section><h2>Agents</h2><p class="quiet">Click a heading to sort. Lent, collected and interest are for the dates above.</p><div id="agents"></div></section>
      <section><h2>Loans</h2><p class="quiet">Click a heading to sort. Amounts are till today.</p><div id="loans"></div></section>`
          : html`<p class="quiet">No loans to show. Change the filters, or give the first loan.</p>`
      }</div>`,
    mount: (el: HTMLElement) => {
      onSubmit($<HTMLFormElement>('form', el), async v => {
        if (v.from > v.to) throw new ApiError(400, { error: 'The From date must be before the To date.', field: 'from' });
        go('#/dashboard?' + new URLSearchParams(v));
      });
      $('#print', el).onclick = () => print();
      if (!now.loans) return;
      for (const [id, chart] of Object.entries(charts)) chartInto($('#' + id, el), series, chart);
      const bars = $('.hbars', el),
        pick = $<HTMLSelectElement>('[name=measure]', el);
      pick.onchange = () => agentBars(bars, d.agents, pick.value as Measure);
      agentBars(bars, d.agents, 'interest');
      sortTable<DashboardAgent>(
        $('#agents', el),
        d.agents,
        [
          ['name', 'Agent', a => html`<a href="#/agents/${a.id}">${a.name}</a>`],
          ['running', 'Running loans', a => a.running, 'r'],
          ['lent', 'Cash lent', a => rs(a.lent), 'r'],
          ['collected', 'Collected', a => rs(a.collected), 'r'],
          ['interest', 'Interest', a => rs(a.interest), 'r'],
          ['out', 'Still out', a => rs(a.out), 'r'],
          ['behind', 'Behind', a => late(a.behind), 'r'],
        ],
        'interest',
      );
      sortTable<DashboardLoan>(
        $('#loans', el),
        d.loans,
        [
          ['borrower', 'Borrower', l => html`<a href="#/borrowers/${l.borrower_id}">${l.borrower}</a><small>${customerId(l.borrower_id)}</small>`],
          ['agent', 'Agent', l => l.agent],
          ['kind', 'Type', l => TYPES[l.kind]],
          ['start_date', 'Given on', l => html`<span class="nowrap">${dmy(l.start_date)}</span>`, 'date'],
          ['state', 'Status', l => STATES[l.state]],
          ['principal', 'Cash lent', l => rs(l.principal), 'r'],
          ['paid', 'Collected', l => rs(l.paid), 'r'],
          ['interest', 'Interest', l => rs(l.interest), 'r'],
          ['out', 'Still out', l => rs(l.out), 'r'],
          ['behind', 'Behind', l => late(l.behind), 'r'],
        ],
        'behind',
        25,
      );
    },
  };
}
