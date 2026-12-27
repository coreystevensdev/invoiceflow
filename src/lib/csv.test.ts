import { describe, expect, it } from "vitest";
import type { InvoiceExtraction } from "./claude";
import { toCsv, toLineItemCsv, toSummaryCsv } from "./csv";

function makeInvoice(
  overrides: Partial<InvoiceExtraction> = {},
): InvoiceExtraction {
  const base: InvoiceExtraction = {
    invoice_number: { value: "INV-1", confidence: "high", reasoning: "" },
    vendor: {
      name: "Acme Co",
      address: "1 Main St",
      confidence: "high",
      reasoning: "",
    },
    bill_date: { value: "2026-04-01", confidence: "high", reasoning: "" },
    due_date: { value: "2026-04-30", confidence: "high", reasoning: "" },
    po_number: { value: "PO-9", confidence: "medium", reasoning: "" },
    subtotal: { value: 100, confidence: "high", reasoning: "" },
    tax: { value: 8, confidence: "high", reasoning: "" },
    total: { value: 108, confidence: "high", reasoning: "" },
    currency: { value: "USD", confidence: "high", reasoning: "" },
    line_items: [],
    flags: [],
  };
  return { ...base, ...overrides };
}

// A quote only counts at the start of a cell, as it does in a spreadsheet.
function readCells(csv: string, separator: string): string[] {
  const cell = new RegExp(
    `[${separator}\\r\\n](?:"((?:[^"]|"")*)"?)?([^${separator}\\r\\n]*)`,
    "g",
  );
  return [...`${separator}${csv}`.matchAll(cell)].map(
    ([, quoted = "", rest]) => quoted.replaceAll('""', '"') + rest,
  );
}

describe("toSummaryCsv", () => {
  it("emits header row first", () => {
    const csv = toSummaryCsv([]);
    expect(csv.split("\r\n")[0]).toBe(
      "invoice_number,vendor_name,vendor_address,bill_date,due_date,po_number,subtotal,tax,total,currency,memo,flags",
    );
  });

  it("escapes commas in values per RFC 4180", () => {
    const csv = toSummaryCsv([
      makeInvoice({
        vendor: {
          name: "Smith, Jones & Co",
          address: null,
          confidence: "high",
          reasoning: "",
        },
      }),
    ]);
    expect(csv).toContain('"Smith, Jones & Co"');
  });

  it("doubles quotes inside values per RFC 4180", () => {
    const csv = toSummaryCsv([
      makeInvoice({
        vendor: {
          name: 'The "Big Boss"',
          address: null,
          confidence: "high",
          reasoning: "",
        },
      }),
    ]);
    expect(csv).toContain('"The ""Big Boss"""');
  });

  it("joins line item descriptions into the memo column", () => {
    const csv = toSummaryCsv([
      makeInvoice({
        line_items: [
          { description: "Widget", quantity: 1, unit_price: 50, amount: 50 },
          { description: "Gadget", quantity: 1, unit_price: 50, amount: 50 },
        ],
      }),
    ]);
    expect(csv).toContain("Widget | Gadget");
  });
});

describe("toLineItemCsv", () => {
  it("emits one row per line item", () => {
    const csv = toLineItemCsv([
      makeInvoice({
        line_items: [
          { description: "A", quantity: 1, unit_price: 50, amount: 50 },
          { description: "B", quantity: 1, unit_price: 50, amount: 50 },
        ],
      }),
    ]);
    const dataRows = csv.split("\r\n").slice(1);
    expect(dataRows).toHaveLength(2);
    expect(dataRows[0]).toContain("A");
    expect(dataRows[1]).toContain("B");
  });

  it("emits a single row with empty line columns when invoice has no items", () => {
    const csv = toLineItemCsv([makeInvoice()]);
    const dataRows = csv.split("\r\n").slice(1);
    expect(dataRows).toHaveLength(1);
    expect(dataRows[0].endsWith(",,,")).toBe(true);
  });

  it("repeats invoice headers across rows for the same invoice", () => {
    const csv = toLineItemCsv([
      makeInvoice({
        line_items: [
          { description: "A", quantity: 1, unit_price: 50, amount: 50 },
          { description: "B", quantity: 1, unit_price: 50, amount: 50 },
        ],
      }),
    ]);
    const dataRows = csv.split("\r\n").slice(1);
    expect(dataRows[0].startsWith("INV-1,Acme Co")).toBe(true);
    expect(dataRows[1].startsWith("INV-1,Acme Co")).toBe(true);
  });
});

describe("cells that start like a formula", () => {
  it.each(["=1+1", "+1+1", "-1+1", "@SUM(A1)"])("keeps %s as text", (name) => {
    const csv = toSummaryCsv([
      makeInvoice({
        vendor: { name, address: null, confidence: "high", reasoning: "" },
      }),
    ]);
    expect(csv.split("\r\n")[1].split(",")[1]).toBe(`"\t${name}"`);
  });

  // One file each with the text in the first, a middle and the last column.
  function filesWith(text: string): string[] {
    const field = { value: text, confidence: "high" as const, reasoning: "" };
    return [
      { invoice_number: field },
      { vendor: { ...field, name: text, address: null } },
      { custom_fields: { f1: { ...field, name: "Note" } } },
    ].map((overrides) => toSummaryCsv([makeInvoice(overrides)]));
  }

  const hidden = [
    "Acme;=1+1;=2+2",
    "Acme, Inc;+1+1",
    "Acme; =1+1",
    'Acme;"=1+1;x',
    'Acme;""=1+1',
    'Acme\n" @SUM(A1)',
    "Acme\r-1+1",
  ];

  it.each(hidden)("keeps %j as text where semicolons split cells", (text) => {
    const formulas = filesWith(text).map((csv) =>
      readCells(csv, ";").filter((cell) => /^ *[=+@-]/.test(cell)),
    );
    expect(formulas).toEqual([[], [], []]);
  });

  it.each(hidden)("keeps %j in one cell where commas do", (text) => {
    const cells = filesWith(text).flatMap((csv) => readCells(csv, ","));
    expect(
      cells.filter((cell) => cell.replaceAll("\t", "") === text),
    ).toHaveLength(3);
  });

  it("leaves a semicolon alone when no formula follows it", () => {
    const text = 'Acme; Sons "Ltd"';
    const cells = filesWith(text).flatMap((csv) => readCells(csv, ","));
    expect(cells.filter((cell) => cell === text)).toHaveLength(3);
  });

  it("leaves negative amounts alone, as numbers or as text", () => {
    const csv = toSummaryCsv([
      makeInvoice({
        total: { value: -45.5, confidence: "high", reasoning: "" },
        custom_fields: {
          f1: { name: "Credit", value: "-45.50", confidence: "high", reasoning: "" },
        },
      }),
    ]);
    const row = csv.split("\r\n")[1].split(",");
    expect([row[8], row.at(-1)]).toEqual(["-45.5", "-45.50"]);
  });
});

describe("custom field columns", () => {
  const custom = (name: string, value: string | number | null) => ({
    name,
    value,
    confidence: "high" as const,
    reasoning: "",
  });

  it("adds a summary column named after the field", () => {
    const csv = toSummaryCsv([
      makeInvoice({ custom_fields: { f1: custom("Account number", "AC-4451") } }),
    ]);
    const [header, row] = csv.split("\r\n");

    expect(header.endsWith(",flags,Account number")).toBe(true);
    expect(row.endsWith(",AC-4451")).toBe(true);
  });

  it("repeats the value on every line item row", () => {
    const csv = toLineItemCsv([
      makeInvoice({
        custom_fields: { f1: custom("Account number", "AC-4451") },
        line_items: [
          { description: "A", quantity: 1, unit_price: 50, amount: 50 },
          { description: "B", quantity: 1, unit_price: 50, amount: 50 },
        ],
      }),
      makeInvoice({ custom_fields: { f1: custom("Account number", "AC-9") } }),
    ]);
    const rows = csv.split("\r\n");

    expect(rows[0].endsWith(",line_amount,Account number")).toBe(true);
    expect(rows.slice(1).map((r) => r.split(",").at(-1))).toEqual([
      "AC-4451",
      "AC-4451",
      "AC-9",
    ]);
  });

  it("keeps invoices with different fields lined up under one header", () => {
    const csv = toSummaryCsv([
      makeInvoice({ custom_fields: { f1: custom("Account number", "AC-4451") } }),
      makeInvoice({ custom_fields: { f2: custom("Job site", "Dock 4") } }),
      makeInvoice(),
    ]);
    const tails = csv.split("\r\n").map((r) => r.split(",").slice(-2));

    expect(tails).toEqual([
      ["Account number", "Job site"],
      ["AC-4451", ""],
      ["", "Dock 4"],
      ["", ""],
    ]);
  });
});

describe("toCsv", () => {
  it("dispatches to the summary formatter", () => {
    const csv = toCsv([makeInvoice()], "summary");
    expect(csv.split("\r\n")[0]).toContain("memo");
  });

  it("leads with a byte-order mark", () => {
    // The README claims UTF-8 with BOM and for a long time it did not emit one.
    // Excel on Windows reads a BOM-less UTF-8 file as Windows-1252.
    expect(toCsv([makeInvoice()], "summary").charCodeAt(0)).toBe(0xfeff);
    expect(toCsv([makeInvoice()], "line_items").charCodeAt(0)).toBe(0xfeff);
  });

  it("puts the mark on the file and not in the rows", () => {
    // The formatters are exported and composable, so a caller joining their
    // output must not get a mark buried mid-file. One file, one mark.
    expect(toSummaryCsv([makeInvoice()]).charCodeAt(0)).not.toBe(0xfeff);
    expect(toLineItemCsv([makeInvoice()]).charCodeAt(0)).not.toBe(0xfeff);
    expect([...toCsv([makeInvoice()], "summary")].filter((c) => c === "\ufeff")).toHaveLength(1);
  });

  it("still parses as a header row once the mark is stripped", () => {
    const csv = toCsv([makeInvoice()], "summary");
    const first = csv.replace(/^\ufeff/, "").split("\r\n")[0];

    expect(first.startsWith("invoice_number,")).toBe(true);
  });

  it("dispatches to the line-item formatter", () => {
    const csv = toCsv([makeInvoice()], "line_items");
    expect(csv.split("\r\n")[0]).toContain("line_description");
  });
});
