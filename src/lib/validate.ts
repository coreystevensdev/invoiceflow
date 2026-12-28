import type {
  InvoiceExtraction,
  ExtractionFlag,
  ExtractionConfidence,
} from "./claude";

const MONEY_TOLERANCE = 0.02;

// ISO 4217 currencies with no cents. Their smallest step is 1, so the same
// two steps of rounding room are 2 whole units.
const NO_CENTS = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
  "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Midnight here. On its own, a bare ISO date would be midnight in UTC. */
function localDate(text: string): Date {
  return new Date(text.replace(/^\d{4}-\d{2}-\d{2}$/, "$&T00:00"));
}

/**
 * Deterministic cross-field validation. Claude produces its own flags in the
 * extraction response; this function runs an independent pass and merges new
 * findings. Two-pass detection (model + deterministic) is a stronger credibility
 * signal than relying on either alone.
 */
export function deterministicFlags(invoice: InvoiceExtraction): ExtractionFlag[] {
  const flags: ExtractionFlag[] = [];

  const subtotal = invoice.subtotal.value;
  const tax = invoice.tax.value;
  const total = invoice.total.value;
  const billDate = invoice.bill_date.value;
  const dueDate = invoice.due_date.value;
  const tolerance = NO_CENTS.has(invoice.currency.value?.toUpperCase() ?? "")
    ? 2
    : MONEY_TOLERANCE;
  const money = (n: number) =>
    `${invoice.currency.value ?? ""} ${n.toFixed(2)}`.trim();

  if (subtotal !== null && tax !== null && total !== null) {
    const computed = round2(subtotal + tax);
    if (Math.abs(computed - total) > tolerance) {
      flags.push({
        severity: "error",
        message: `Math doesn't add up: subtotal (${money(subtotal)}) + tax (${money(tax)}) = ${money(computed)}, but total is ${money(total)}.`,
      });
    }
  }

  if (invoice.line_items.length > 0 && subtotal !== null) {
    const lineSum = invoice.line_items
      .map((li) => li.amount ?? 0)
      .reduce((a, b) => a + b, 0);
    const lineSumRounded = round2(lineSum);
    if (Math.abs(lineSumRounded - subtotal) > tolerance) {
      flags.push({
        severity: "warning",
        message: `Line items sum to ${money(lineSumRounded)}, but subtotal is ${money(subtotal)}.`,
      });
    }
  }

  if (total !== null && total <= 0) {
    flags.push({
      severity: "warning",
      message: `Total is ${money(total)}, expected a positive value.`,
    });
  }

  if (billDate && dueDate) {
    const bill = localDate(billDate);
    const due = localDate(dueDate);
    if (!isNaN(bill.getTime()) && !isNaN(due.getTime()) && due < bill) {
      flags.push({
        severity: "error",
        message: `Due date (${dueDate}) is before bill date (${billDate}).`,
      });
    }
  }

  if (billDate) {
    const bill = localDate(billDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (!isNaN(bill.getTime()) && bill > today) {
      flags.push({
        severity: "warning",
        message: `Bill date (${billDate}) is in the future.`,
      });
    }
  }

  if (!invoice.vendor.name) {
    flags.push({
      severity: "warning",
      message: "Vendor name could not be extracted.",
    });
  }

  return flags;
}

/**
 * Merge Claude's flags with deterministic flags, de-duplicating by message.
 */
// The conditions this module computes. The prompt tells the model not to check
// them, but a prompt is a request and this is the check: a model flag classified
// into a condition the code already owns is dropped, whether or not the code
// raised one. If the code evaluated the condition, the code's verdict stands.
type FlagCondition =
  | "subtotal_plus_tax_vs_total"
  | "line_items_vs_subtotal"
  | "non_positive_total"
  | "due_before_bill"
  | "future_bill_date"
  | "missing_vendor";

// Deliberately conservative. A model flag only classifies when its wording is
// unambiguous about which computed condition it concerns; anything else stays,
// because silencing a genuine observation the code cannot make is the worse
// error. Order matters: line-items wording is checked before the subtotal/total
// wording, since a message can mention both and the more specific one wins.
const MODEL_FLAG_PATTERNS: ReadonlyArray<readonly [FlagCondition, RegExp]> = [
  ["line_items_vs_subtotal", /line[- ]?items?[\s\S]{0,20}(sum|total)[\s\S]{0,80}subtotal|subtotal[\s\S]{0,80}line[- ]?items?/i],
  ["subtotal_plus_tax_vs_total", /subtotal[\s\S]{0,20}\+[\s\S]{0,20}tax|add(s)? up|does not equal total/i],
  ["due_before_bill", /due date[\s\S]{0,40}before[\s\S]{0,40}bill date/i],
  ["future_bill_date", /bill date[\s\S]{0,40}(future|after today)/i],
  ["non_positive_total", /total is (0|zero|negative|\$?-)/i],
  ["missing_vendor", /vendor name (is )?(missing|absent|not)/i],
];

function classifyModelFlag(message: string): FlagCondition | null {
  for (const [condition, pattern] of MODEL_FLAG_PATTERNS) {
    if (pattern.test(message)) return condition;
  }
  return null;
}

export function mergeFlags(
  modelFlags: ExtractionFlag[],
  detFlags: ExtractionFlag[],
): ExtractionFlag[] {
  const seen = new Set<string>();
  const merged: ExtractionFlag[] = [];

  for (const flag of detFlags) {
    const key = `${flag.severity}:${flag.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(flag);
    }
  }

  for (const flag of modelFlags) {
    // Exact-string dedupe alone never fired across sources: the code's message
    // is fixed and the model's is prose, so both survived and a user saw one
    // finding twice in different words.
    // Classifying at all is the same thing as being a condition this module
    // computes: every FlagCondition is one, so a classified model flag is always
    // a restatement of the code's own verdict. A set of "computed" conditions
    // used to sit here, but it listed the whole union and nothing links a Set
    // literal to a union at compile time, so it could not have caught a seventh
    // condition that the code does not evaluate. If one is ever added, this is
    // where it has to branch.
    if (classifyModelFlag(flag.message)) continue;

    const key = `${flag.severity}:${flag.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(flag);
    }
  }

  return merged;
}

export interface ConfidenceSummary {
  high: number;
  medium: number;
  low: number;
  empty: number;
}

/**
 * Count per-field confidence levels for webhook consumers and UI summary.
 * Line items are not counted here because they share a single reasoning string.
 *
 * A field with no value is counted as empty rather than by its confidence. The
 * prompt tells the model to null a field it cannot extract confidently, so the
 * null arrives with a confidence attached, and an invoice that simply has no PO
 * number was reporting a low-confidence read of a field that is not there.
 */
export function confidenceSummary(
  invoice: InvoiceExtraction,
): ConfidenceSummary {
  const summary: ConfidenceSummary = { high: 0, medium: 0, low: 0, empty: 0 };
  const fields: Array<[ExtractionConfidence, boolean]> = [
    [invoice.invoice_number.confidence, invoice.invoice_number.value !== null],
    // vendor carries name and address instead of one value, so an empty vendor
    // is a missing name; an address with no name is still nothing to bill
    [invoice.vendor.confidence, invoice.vendor.name !== null],
    [invoice.bill_date.confidence, invoice.bill_date.value !== null],
    [invoice.due_date.confidence, invoice.due_date.value !== null],
    [invoice.po_number.confidence, invoice.po_number.value !== null],
    [invoice.subtotal.confidence, invoice.subtotal.value !== null],
    [invoice.tax.confidence, invoice.tax.value !== null],
    [invoice.total.confidence, invoice.total.value !== null],
    [invoice.currency.confidence, invoice.currency.value !== null],
  ];
  for (const custom of Object.values(invoice.custom_fields ?? {})) {
    fields.push([custom.confidence, custom.value !== null]);
  }
  for (const [confidence, read] of fields) {
    if (read) summary[confidence]++;
    else summary.empty++;
  }
  return summary;
}
