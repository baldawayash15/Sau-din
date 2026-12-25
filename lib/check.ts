import { today, addDays } from './money.ts';

class Problem extends Error {
  status: number;
  field?: string;
  borrower_id?: number;
  constructor(status: number, message: string, field?: string) {
    super(message);
    this.status = status;
    this.field = field;
  }
}
const bad: (message: string, field?: string) => never = (message, field) => {
  throw new Problem(400, message, field);
};

// Aadhaar's built-in check digit (Verhoeff): catches one wrong digit or two swapped ones.
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const verhoeffOk = (s: string) => [...s].reverse().reduce((c, ch, i) => D[c][P[i % 8][+ch]], 0) === 0;

const text = (v: unknown, field: string, label: string, max = 200, min = 1) => {
  const s = String(v ?? '')
    .trim()
    .replace(/[ \t]+/g, ' ');
  if (s.length < min) bad(min > 1 ? `${label} needs at least ${min} characters.` : `Enter the ${label.toLowerCase()}.`, field);
  if (s.length > max) bad(`${label} can have at most ${max} characters.`, field);
  return s;
};

function mobile(v: unknown, field: string, label: string): string;
function mobile(v: unknown, field: string, label: string, optional: true): string | null;
function mobile(v: unknown, field: string, label: string, optional?: boolean) {
  let s = String(v ?? '').replace(/[\s-]/g, '');
  if (!s && optional) return null;
  s = s.replace(/^(\+91|91(?=\d{10}$)|0(?=\d{10}$))/, '');
  if (!/^[6-9]\d{9}$/.test(s)) bad(`${label} must be 10 digits and start with 6, 7, 8 or 9.`, field);
  return s;
}

const date = (v: unknown, field: string, label: string) => {
  const s = String(v ?? '');
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z')) || new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) !== s)
    bad(`Enter the ${label.toLowerCase()}.`, field);
  return s;
};

const dob = (v: unknown) => {
  const s = date(v, 'dob', 'Date of birth');
  const t = today();
  const adult = `${+t.slice(0, 4) - 18}${t.slice(4)}`;
  if (s > adult) bad('The borrower must be at least 18 years old.', 'dob');
  if (s < `${+t.slice(0, 4) - 100}${t.slice(4)}`) bad('Check the year of birth.', 'dob');
  return s;
};

const aadhaar = (v: unknown, mode: string) => {
  const s = String(v ?? '').replace(/[\s-]/g, '');
  if (mode === 'last4') {
    if (!/^\d{4}$/.test(s)) bad('Enter only the last 4 digits of the Aadhaar number.', 'aadhaar');
    return s;
  }
  if (!/^\d{12}$/.test(s)) bad('Aadhaar number must be 12 digits.', 'aadhaar');
  if (/^[01]/.test(s) || !verhoeffOk(s)) bad('This Aadhaar number is not valid. Check each digit against the card.', 'aadhaar');
  return s;
};

const pan = (v: unknown) => {
  const s = String(v ?? '')
    .replace(/\s/g, '')
    .toUpperCase();
  if (!s) return null;
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(s)) bad('PAN must look like ABCDE1234F.', 'pan');
  return s;
};

// Amounts arrive in paise and must be whole rupees.
const rupees = (v: unknown, field: string, label: string) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v % 100) bad(`${label} must be a whole number of rupees.`, field);
  if (v > 1e11) bad(`${label} is too large.`, field);
  return v;
};

const password = (v: unknown, field = 'password') => {
  const s = String(v ?? '');
  if (s.length < 8) bad('Password needs at least 8 characters.', field);
  if (s.length > 200) bad('Password is too long.', field);
  return s;
};

const loginId = (v: unknown) => {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(s)) bad('Login ID needs 3 to 30 letters or numbers, with no spaces.', 'login_id');
  return s;
};

const clientId = (v: unknown) => (typeof v === 'string' && /^[\w-]{16,64}$/.test(v) ? v : bad('Please reload the app and try again.'));

export { Problem, bad, text, mobile, date, dob, aadhaar, pan, rupees, password, loginId, clientId, verhoeffOk, addDays };
