// The shapes of the records and of every answer the API gives. The screens in public/ use the same ones,
// so a change here shows up as a compile error on both sides. Only types: nothing in this file runs.
// Money is whole paise. Dates are YYYY-MM-DD text in Indian time. Yes/no columns are 1 or 0.

export type Role = 'lender' | 'agent';
export type LoanKind = 'daily' | 'monthly';
export type LoanStatus = 'active' | 'closed' | 'cancelled';
export type CashKind = 'given' | 'returned';
export type ExpenseKind = 'emi' | 'rent' | 'salary' | 'other';

export interface User {
  id: number;
  role: Role;
  name: string;
  login_id: string;
}
export interface UserRow extends User {
  mobile: string | null;
  pass_hash: string;
  active: number;
  created_at: string;
}

export interface PlanTerms {
  kind: LoanKind;
  total: number;
  principal: number;
  days: number;
  monthly: number;
}
export interface Plan extends PlanTerms {
  id: number;
}

export interface LoanRow extends PlanTerms {
  id: number;
  borrower_id: number;
  given_by: number;
  interest: number;
  daily: number;
  office_cash: number;
  start_date: string;
  status: LoanStatus;
  client_id: string | null;
  created_at: string;
}
/** A row of loan_view. */
export interface LoanView extends LoanRow {
  agent_id: number;
  borrower: string;
  mobile: string;
  alt_mobile: string | null;
  address: string;
  agent: string;
  paid: number;
  principal_back: number;
  interest_got: number;
}
/** What a borrower owes on a given day. interest_due and next_due are only there for monthly loans. */
export interface Position {
  day_no: number;
  balance: number;
  paid_today: number;
  due_today: number;
  behind: number;
  term_over: boolean;
  ends_on: string | null;
  interest_due?: number;
  next_due?: string | null;
}
export type Loan = Omit<LoanView, 'client_id' | 'created_at'> & Position;

export interface Entry {
  id: number;
  date: string;
  amount: number;
  principal: number;
  interest: number;
  voided_at: string | null;
  void_reason: string | null;
  office_cash: number;
  by: string;
}
export type LoanWithEntries = Loan & { entries: Entry[] };

export interface BorrowerRow {
  id: number;
  agent_id: number;
  name: string;
  dob: string;
  address: string;
  aadhaar_enc: string | null;
  aadhaar_hash: string | null;
  aadhaar_last4: string;
  aadhaar_consent_at: string;
  pan: string | null;
  mobile: string;
  alt_mobile: string | null;
  created_at: string;
}
export type Borrower = Omit<BorrowerRow, 'aadhaar_enc' | 'aadhaar_hash'> & { agent: string; aadhaar_full: boolean };
export interface BorrowerListRow {
  id: number;
  name: string;
  mobile: string;
  address: string;
  pan: string | null;
  aadhaar_last4: string;
  agent: string;
  can_delete: number;
  paid_up: number;
  balance: number;
  behind: number;
}

export interface CashMove {
  id: number;
  agent_id: number;
  date: string;
  kind: CashKind;
  amount: number;
  note: string | null;
  created_at: string;
}

export interface AgentTotals {
  id: number;
  name: string;
  login_id: string;
  mobile: string;
  active: number;
  borrowers: number;
  active_loans: number;
  lent: number;
  collected: number;
  principal_back: number;
  interest: number;
  lent_by_agent: number;
  collected_by_agent: number;
  interest_by_agent: number;
  cash_given: number;
  cash_returned: number;
}
export interface AgentBook extends AgentTotals {
  to_collect: number;
  cash: number;
  interest_held: number;
}

export interface Expense {
  id: number;
  date: string;
  category: ExpenseKind;
  amount: number;
  note: string | null;
}

export interface Split {
  principal: number;
  interest: number;
}
export interface Received extends Split {
  amount: number;
}

// ---------- what the API answers ----------

export interface MeReply {
  user: User | null;
  demo: boolean;
  needs_setup: boolean;
  business: string;
  aadhaar_mode: string;
  today: string;
  receipts: string;
  /** The public Turnstile key, or null when the login has no bot check. */
  turnstile: string | null;
}
export interface BackupState {
  last_download: string | null;
  overdue: boolean;
  problem: string | null;
}
export interface WeeklyBackup {
  name: string;
  date: string;
  size: number;
}
export interface BackupsReply extends BackupState {
  weekly: WeeklyBackup[];
}

export interface SummaryAgent {
  id: number;
  name: string;
  cash: number;
  collected_today: number;
  due_today: number;
  visits: number;
  visited: number;
  behind: number;
}
export interface SummaryReply {
  today: string;
  collected_today: Received;
  given_today: { n: number; amount: number };
  due_today: number;
  lent: number;
  collected: number;
  interest: number;
  expenses: number;
  out: number;
  to_collect: number;
  agents: SummaryAgent[];
  behind: Loan[];
  backup: BackupState;
  behind_count: number;
}

export interface AgentsReply {
  agents: AgentBook[];
}
export interface AgentReply {
  agent: AgentBook;
  loans: Loan[];
  cash: CashMove[];
}

export interface ReportRow extends Received {
  id: number;
  date: string;
  grand: number;
  kind: LoanKind;
  balance: number;
  agent: string;
  borrower_id: number;
  borrower: string;
  dob: string;
  address: string;
  aadhaar_last4: string;
  pan: string | null;
  mobile: string;
  alt_mobile: string | null;
}
export interface ReportReply {
  from: string;
  to: string;
  total: Received;
  count: number;
  rows: ReportRow[];
}

export interface ExpensesReply {
  from: string;
  to: string;
  rows: Expense[];
  by: Record<ExpenseKind, number>;
  total: number;
  interest: number;
  all: { interest: number; expenses: number };
}

export interface PlansReply {
  plans: Plan[];
}
export interface SettingsReply extends PlansReply {
  business: string;
  aadhaar_mode: string;
  receipts: string;
  full_aadhaar: number;
  activity: { at: string; action: string; name: string | null }[];
}

export interface BorrowersReply {
  borrowers: BorrowerListRow[];
}
export interface BorrowerReply {
  borrower: Borrower;
  loans: LoanWithEntries[];
}
export interface NewLoanReply {
  borrower_id: number;
}

export interface TodayReply {
  today: string;
  loans: Loan[];
}
export interface RecordDay extends Received {
  date: string;
  lent: number;
  n: number;
}
export interface MyRecordReply {
  book: AgentBook;
  days: RecordDay[];
}

export type Step = 'day' | 'week' | 'month' | 'year';
export type LoanState = 'ontime' | 'behind' | 'paid';
export interface Period {
  from: string;
  to: string;
  lent: number;
  collected: number;
  principal: number;
  interest: number;
  out: number;
}
export interface DashboardTotals {
  lent: number;
  loans: number;
  collected: number;
  principal: number;
  interest: number;
}
export interface DashboardAgent {
  id: number;
  name: string;
  running: number;
  lent: number;
  collected: number;
  interest: number;
  out: number;
  behind: number;
}
export interface DashboardLoan {
  id: number;
  borrower_id: number;
  borrower: string;
  agent: string;
  kind: LoanKind;
  state: LoanState;
  start_date: string;
  principal: number;
  paid: number;
  interest: number;
  out: number;
  behind: number;
}
export interface DashboardReply {
  today: string;
  from: string;
  to: string;
  step: Step;
  series: Period[];
  period: DashboardTotals;
  before: DashboardTotals | null;
  now: {
    loans: number;
    running: number;
    lent: number;
    back: number;
    interest: number;
    out: number;
    out_behind: number;
    to_collect: number;
    behind: number;
    behind_count: number;
  };
  agents: DashboardAgent[];
  loans: DashboardLoan[];
}
