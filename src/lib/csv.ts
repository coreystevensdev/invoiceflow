import type { InvoiceExtraction } from "./claude";

/**
 * CSV-escape a cell value. Wraps in double quotes when the value contains
 * commas, quotes, newlines, or leading/trailing whitespace; doubles internal
 * quote marks per RFC 4180.
 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  // A spreadsheet runs a cell that starts like this as a formula, and the text
  // came off somebody else's invoice. The tab keeps it text. Where the decimal
  // mark is a comma, Excel also starts a cell after a semicolon, and some
  // readers drop a quote or a space in front of the formula.
  if (Number.isNaN(Number(s))) {
    s = s.replace(/(^|[;\r\n])(?=[" ]*[=+\-@])/g, "$1\t");
  }
  if (/[",\r\n]/.test(s) || s.trim() !== s) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toRow(values: unknown[]): string {
  return values.map(csvCell).join(",");
}

function flagString(invoice: InvoiceExtraction): string {
  return invoice.flags.map((f) => `${f.severity}: ${f.message}`).join("; ");
}

const SUMMARY_HEADERS = [
  "invoice_number",
  "vendor_name",
  "vendor_address",
  "bill_date",
  "due_date",
  "po_number",
  "subtotal",
  "tax",
  "total",
  "currency",
  "memo",
  "flags",
];

const LINE_ITEM_HEADERS = [
  "invoice_number",
  "vendor_name",
  "bill_date",
  "due_date",
  "total",
  "currency",
  "line_description",
  "line_quantity",
  "line_unit_price",
  "line_amount",
];

// Invoices sent together can have been read with different custom fields, so
// each field gets one column and an invoice without it leaves the cell empty.
function customColumns(invoices: InvoiceExtraction[]) {
  const names = new Map<string, string>();
  for (const inv of invoices) {
    for (const [id, field] of Object.entries(inv.custom_fields ?? {})) {
      names.set(id, field.name ?? id);
    }
  }
  return {
    headers: [...names.values()],
    valuesOf: (inv: InvoiceExtraction) =>
      [...names.keys()].map((id) => inv.custom_fields?.[id]?.value),
  };
}

/**
 * Format A: one row per invoice. Use when the prospect just wants a list of
 * bills to pay.
 */
export function toSummaryCsv(invoices: InvoiceExtraction[]): string {
  const custom = customColumns(invoices);
  const rows = [toRow([...SUMMARY_HEADERS, ...custom.headers])];
  for (const inv of invoices) {
    const memo = inv.line_items
      .map((li) => li.description)
      .filter(Boolean)
      .join(" | ");
    rows.push(
      toRow([
        inv.invoice_number.value,
        inv.vendor.name,
        inv.vendor.address,
        inv.bill_date.value,
        inv.due_date.value,
        inv.po_number.value,
        inv.subtotal.value,
        inv.tax.value,
        inv.total.value,
        inv.currency.value,
        memo,
        flagString(inv),
        ...custom.valuesOf(inv),
      ]),
    );
  }
  return rows.join("\r\n");
}

/**
 * Format B: one row per line item, invoice headers repeated. Use when the
 * prospect wants to categorize individual line items for bookkeeping.
 */
export function toLineItemCsv(invoices: InvoiceExtraction[]): string {
  const custom = customColumns(invoices);
  const rows = [toRow([...LINE_ITEM_HEADERS, ...custom.headers])];
  for (const inv of invoices) {
    if (inv.line_items.length === 0) {
      rows.push(
        toRow([
          inv.invoice_number.value,
          inv.vendor.name,
          inv.bill_date.value,
          inv.due_date.value,
          inv.total.value,
          inv.currency.value,
          null,
          null,
          null,
          null,
          ...custom.valuesOf(inv),
        ]),
      );
      continue;
    }
    for (const li of inv.line_items) {
      rows.push(
        toRow([
          inv.invoice_number.value,
          inv.vendor.name,
          inv.bill_date.value,
          inv.due_date.value,
          inv.total.value,
          inv.currency.value,
          li.description,
          li.quantity,
          li.unit_price,
          li.amount,
          ...custom.valuesOf(inv),
        ]),
      );
    }
  }
  return rows.join("\r\n");
}

export type CsvFormat = "summary" | "line_items";

// Excel on Windows reads a UTF-8 file without this as Windows-1252, which turns
// a vendor name like "Ação" into mojibake in the first column a user looks at.
// On the entry point rather than in the two formatters, so callers composing
// CSV text still get clean rows and only the downloaded file carries it.
const BOM = "\ufeff";

export function toCsv(
  invoices: InvoiceExtraction[],
  format: CsvFormat,
): string {
  const body =
    format === "summary" ? toSummaryCsv(invoices) : toLineItemCsv(invoices);
  return BOM + body;
}
