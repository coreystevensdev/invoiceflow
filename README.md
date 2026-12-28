# InvoiceFlow

[![CI](https://github.com/coreystevensdev/invoiceflow/actions/workflows/ci.yml/badge.svg)](https://github.com/coreystevensdev/invoiceflow/actions/workflows/ci.yml)
<img src="https://img.shields.io/badge/tests-298-brightgreen" alt="298 tests">

Upload an invoice as a PDF or a photo, and InvoiceFlow pulls out the vendor, dates, line items, tax and total, ready for a spreadsheet.

**[Try the live demo](https://invoiceflow-cs.vercel.app)**

Built with TypeScript, Next.js, React, Claude and Zod.

![InvoiceFlow's start page. A box to upload a PDF or image sits above an example of what comes back: invoice number, vendor, bill date, due date, subtotal and total.](public/screenshots/start-page.png)

> [!NOTE]
> InvoiceFlow doesn't save your invoices. Each file is sent to Anthropic's Claude to be read, so Anthropic's data policy covers that step.

## Problem

Bills arrive as PDFs and photos, and someone has to retype them into accounting software. Programs that look for values in fixed spots break when a vendor changes its layout. The hard part is knowing what a number means: a subtotal is not a total, and an order number is not an invoice number.

## Solution

Claude reads the whole invoice, so there is no template to set up for each vendor. InvoiceFlow checks the math and the dates, then exports a CSV file. You can add your own fields, such as an account number. With a single invoice, you also see Claude's note on where it found each main value, and you can correct it first.

## Evaluation

150 made-up invoices with known answers were read and scored. All but one went to Claude as plain text in the same layout, skipping the step that reads a PDF. So the score says very little about PDFs, and nothing about scans or photos.

| Metric | Result | What it tells you |
| --- | --- | --- |
| Invoice pass rate | 100.0% (150/150) | Every invoice had all nine scored values right |
| Field accuracy | 100.0% (1350/1350) | None wrong out of the 1,300 it checked. The other 50 aren't printed on the invoices |

The same invoices passed all seven full runs from November 22 to December 21, 2026. That shows steady results on easy invoices, not messy ones. Line items aren't scored, and neither is the route the page uses for a single file.

One invoice prints a subtotal that doesn't match its own line items. Having Claude explain itself before answering took that one from 4 right out of 10 to all 10. The [scoring rules](docs/readme-engineering-reference.md#extraction-accuracy) and [full results](eval-results/accuracy-table.md) are published.

## Architecture

```mermaid
---
config:
  flowchart:
    wrappingWidth: 280
---
flowchart TB
    U["PDF or photo"] --> T["Does every page have text?"]
    T -->|yes| X["Send the text"]
    T -->|"no, some of it is a scan or photo"| V["Send the file itself"]
    X --> C["Claude fills in a fixed set of fields"]
    V --> C
    C --> K["Check the fields, math and dates"]
    K --> R["Review, edit and export"]
```

Values appear on the page as Claude finds them, and count as final only after the checks pass.

## Tech stack

| Layer | Technology | Why |
| --- | --- | --- |
| App | Next.js and React | The page and its upload routes ship together |
| Reading | Claude | Can tell a subtotal from a total, with no rules to maintain for each vendor |
| Checking | Zod | One definition describes every field, and an answer that doesn't fit is rejected |
| PDF text | pdf-parse | Sending a PDF's text costs less than sending the whole file |
| Spending limit | A cost check in TypeScript | Refuses new files once the month's budget is used. The idea became [rolling-cost-cap](https://github.com/coreystevensdev/rolling-cost-cap) |
| Hosting | Vercel | No invoice is saved, so there is no server or database to run |

## Getting started

```bash
git clone https://github.com/coreystevensdev/invoiceflow.git
cd invoiceflow
npm install
cp .env.example .env.local   # add your Anthropic API key
npm run dev                  # then open http://localhost:3000
```

## Testing

298 tests run with `npm test`. They cover 89% of lines in the files they load, about 54% of the whole app. CI stops the 89% from dropping. The page itself has no tests, though its error box and its list of several files do.

AI tools helped with development, and the tests and the evaluation check the results.

## Known limitations

- Nothing is saved, so there is no history and a stopped batch can't be resumed.
- Each server copy keeps its own request limits and budget, so real totals can run higher.
- Scans and photos cost more to read than a PDF with text.
- With several files at once, your own fields are in the CSV but not on the page.

[The full list](docs/readme-engineering-reference.md#known-limitations) also covers CSV imports and test gaps.

## Documentation

- [Engineering reference](docs/readme-engineering-reference.md): routes, error types, costs, security and scoring
- [Decision records](docs/adr/): why it works this way, and what was turned down
- [Tellsight](https://github.com/coreystevensdev/tellsight), a related project that explains what is in a CSV

## License

[MIT](LICENSE)
