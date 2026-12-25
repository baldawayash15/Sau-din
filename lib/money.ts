// All money is stored in paise (whole numbers) so totals never drift.

import type { LoanView, Position, Split } from './types.ts';

const DAY = 86400000;
const IST = 5.5 * 3600000;

const today = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const toMs = (d: string) => Date.parse(d + 'T00:00:00Z');
const addDays = (d: string, n: number) => new Date(toMs(d) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((toMs(b) - toMs(a)) / DAY);

// Part of `paid` that is the lender's own money coming back. The rest is interest.
// Working from the running total means the parts always add up exactly on the last day.
const principalIn = (loan: Pick<LoanView, 'total' | 'principal'>, paid: number) =>
  paid >= loan.total ? loan.principal : Math.round((loan.principal * paid) / loan.total);

function split(loan: Pick<LoanView, 'total' | 'principal'>, paidBefore: number, amount: number): Split {
  const principal = principalIn(loan, paidBefore + amount) - principalIn(loan, paidBefore);
  return { principal, interest: amount - principal };
}

// Same date in a later month. 31 January plus one month is the last day of February.
function addMonths(d: string, n: number) {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
}
// Months whose interest has fallen due by `day` (due dates are 1, 2, 3... months after the start).
function monthsDue(start: string, day: string) {
  let n = 0;
  while (addMonths(start, n + 1) <= day) n++;
  return n;
}
// Months that have begun by `day`. Returning the money part-way through a month costs that whole month.
const monthsBegun = (start: string, day: string) => { const n = monthsDue(start, day); return Math.max(1, addMonths(start, n) === day ? n : n + 1); };
const closingInterest = (loan: Pick<LoanView, 'start_date' | 'monthly' | 'interest_got'>, day: string) => Math.max(0, monthsBegun(loan.start_date, day) * loan.monthly - loan.interest_got);

// Monthly loan: interest every month, and the whole loan amount back at the end.
function monthlyPosition(loan: LoanView, paidToday: number, day: string): Position {
  const open = loan.status === 'active', got = loan.interest_got;
  const due = monthsDue(loan.start_date, day) * loan.monthly;
  const dueBefore = monthsDue(loan.start_date, addDays(day, -1)) * loan.monthly;
  const interestDue = open ? Math.max(0, due - got) : 0;
  return {
    day_no: daysBetween(loan.start_date, day),
    balance: open ? loan.principal + interestDue : 0,
    paid_today: paidToday,
    due_today: open ? (due > dueBefore ? Math.max(0, Math.min(loan.monthly, due - (got - paidToday))) : 0)
      : loan.status === 'closed' ? paidToday : 0,
    behind: open ? Math.max(0, dueBefore - got) : 0,
    interest_due: interestDue,
    next_due: open ? addMonths(loan.start_date, Math.floor(got / loan.monthly) + 1) : null,
    term_over: false,
    ends_on: null,
  };
}

// What a borrower owes on a given day. Day 1 is the day after the money is given.
function position(loan: LoanView, paidToday: number, day: string): Position {
  if (loan.kind === 'monthly') return monthlyPosition(loan, paidToday, day);
  const expectedBy = (n: number) => Math.max(0, Math.min(n, loan.days)) * loan.daily;
  const dayNo = daysBetween(loan.start_date, day);
  const paidBefore = loan.paid - paidToday;
  const balance = loan.total - loan.paid;
  const inTerm = dayNo >= 1 && dayNo <= loan.days;
  const open = loan.status === 'active';
  return {
    day_no: dayNo,
    balance,
    paid_today: paidToday,
    due_today: loan.status !== 'cancelled' && inTerm
      ? Math.max(0, Math.min(loan.daily, expectedBy(dayNo) - paidBefore)) : 0,
    behind: open ? Math.max(0, expectedBy(dayNo - 1) - loan.paid) : 0,
    term_over: open && dayNo > loan.days,
    ends_on: addDays(loan.start_date, loan.days),
  };
}

export { today, addDays, daysBetween, split, position, addMonths, monthsBegun, closingInterest };
