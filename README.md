<p align="center">
  <img src="public/screenshots/banner-v2.png" alt="InvoiceFlow" width="100%">
</p>

<p align="center">
  <a href="https://invoiceflow-cs.vercel.app"><img src="https://img.shields.io/badge/live--demo-invoiceflow--cs.vercel.app-2563eb?style=flat" alt="Live demo"></a>
  <a href="https://github.com/coreystevensdev/invoiceflow/actions/workflows/ci.yml"><img src="https://github.com/coreystevensdev/invoiceflow/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/tests-179-brightgreen.svg" alt="179 tests">
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT License">
</p>

# InvoiceFlow

**[Try it now](https://invoiceflow-cs.vercel.app): drop a PDF or invoice image, get structured JSON back.**

Uploads PDFs or images of invoices and extracts vendor, line items, tax, total, and due date as structured JSON. Each extracted field includes the source text Claude used to derive it, surfaced via keyboard-accessible tooltips. Supports batch uploads, CSV export in two row shapes (one per invoice or one per line item), and POST-to-webhook forwarding. Define custom fields on the landing page to extract domain-specific data beyond the standard nine.

## Engineering at a glance

- PDF text and vision extraction with schema-validated output and source evidence.
- Batch processing, CSV export and webhook forwarding.
- In-memory processing, typed errors and webhook SSRF safeguards.
- Reported evaluation on 150 invoices; see accuracy section for sampling limitations.

## If you only read one thing

- **[Extraction accuracy](#extraction-accuracy)** is the measurement and the
  honest reading of it. The corpus sweeps 150 of 150, and that section says why
  a clean sweep is weaker evidence than it looks: one sample per invoice and no
  pinned temperature, so a 99%-per-fixture system would still sweep about 22% of
  the time. It also carries the key-order finding, which is the one real result
  here.
- **[Known limitations](#known-limitations)** names eight specific gaps, including
  that the 20-per-hour extract cap is really 20 per hour per instance under
  horizontal scale.
- **[How this was built](#how-this-was-built)** is what constrains the model
  rather than what calls it: a schema enforced at the SDK boundary, ten typed
  error codes the compiler will not let you half-wire, and an SSRF guard on
  webhook URLs.

## Problem

Finance and accounting workflows that handle vendor invoices copy vendor names, line items, tax amounts, totals, and due dates into accounting software by hand. Rules-based parsers and template matchers break on new invoice layouts and require per-vendor maintenance. The core challenge is understanding what fields mean in context: distinguishing a subtotal from a grand total, or an order number from an invoice number, requires understanding document structure rather than just extracting characters.

## Solution

Drop any PDF or invoice image and get structured JSON back. Claude reads the document with a Zod schema enforced at the SDK boundary, extracting the nine standard fields plus any custom fields defined at runtime. Each field returns with the source text used to derive it. No login, no database, no file storage: every document processes in memory within a single Vercel Function and disappears when the request ends. PDFs run through `pdf-parse` for the text layer first; scanned PDFs and uploaded images route to Claude vision. Same Zod schema, same response shape either way.

## Features

<p align="center">
  <img src="public/screenshots/landing-v2.png" alt="InvoiceFlow landing page with dropzone for PDF upload" width="100%">
</p>

<p align="center">
  <img src="public/screenshots/extract-success-v2.png" alt="Side-by-side PDF preview and extracted fields with confidence dots" width="100%">
</p>

<p align="center">
  <img src="public/screenshots/extract-highlight-v2.png" alt="Image upload with click-to-highlight: hovering the Vendor field highlights the source region in the invoice image" width="100%">
</p>

<p align="center">
  <img src="public/screenshots/batch-extraction-v2.png" alt="Batch upload: three PDFs extracted in parallel with per-file status icons, vendor totals, and bulk CSV download buttons" width="100%">
</p>

<table>
<tr>
<td width="50%"><img src="public/screenshots/custom-fields-v2.png" alt="Custom fields disclosure with two user-defined fields (Cost Center, PO Reference) and their Claude-facing descriptions"></td>
<td width="50%"><img src="public/screenshots/extract-json-v2.png" alt="JSON view tab showing the api/extract response shape"></td>
</tr>
<tr>
<td width="50%"><img src="public/screenshots/csv-export-v2.png" alt="CSV export buttons for the summary and line-item row shapes"></td>
<td width="50%"><img src="public/screenshots/error-state-v2.png" alt="Typed error surface with code, retry guidance, and correlation id"></td>
</tr>
</table>

## Architecture

```mermaid
sequenceDiagram
    participant Browser
    participant Vercel Function
    participant Anthropic API

    Browser->>Vercel Function: POST PDF/image
    Vercel Function->>Vercel Function: rate-limit by IP
    Vercel Function->>Vercel Function: detect type from MIME + magic bytes
    Note over Vercel Function: PDF -> pdf-parse -> text<br/>image -> base64-encode bytes
    Vercel Function->>Anthropic API: messages.parse(sys+user)
    Note over Anthropic API: text path: text user message<br/>image path: image content block<br/>system prompt cached either way<br/>Zod schema enforces output
    Anthropic API-->>Vercel Function: parsed_output, usage
    Vercel Function->>Vercel Function: deterministic flags + merge
    Vercel Function->>Vercel Function: cost guard, 3x rolling median?
    Vercel Function->>Vercel Function: log usage by correlation id
    Vercel Function-->>Browser: JSON + correlation id
```

Everything inside the function is one Node.js process. No queue, no worker, no background job. Vercel's Fluid Compute reuses the instance across concurrent requests, so the in-memory cost history and rate-limit buckets persist across warm invocations (per-instance, not globally, see "Known limitations").

## Tech Stack

| Layer | Technology | Why |
|---|---|---|
| Framework | Next.js 16 (App Router) | Server Components for zero-JS landing; Fluid Compute for 300s extraction timeout; `src/proxy.ts` middleware for per-request CSP nonce |
| AI | Anthropic `claude-sonnet-4-6` | `messages.parse()` + `zodOutputFormat` validates response at the SDK boundary; system prompt marked for ephemeral caching, though see the caching note below for whether it engages; reasoning string per field is native to the API |
| Validation | Zod 4 | `Record<ExtractionErrorCode, Shape>` enforces exhaustiveness: adding a new error code that misses `STATUS_BY_CODE` or `ERROR_DESCRIPTIONS` fails to compile |
| PDF text | pdf-parse + pdfjs-dist | pdf-parse extracts the text layer server-side; pdfjs-dist handles iOS Safari client-side preview (requires legacy canvas build + static worker) |
| Styling | Tailwind CSS 4 | Ledger-paper design tokens in `@theme inline`; no component library; `prefers-reduced-motion` and `focus-visible` globally enforced |
| Security | `src/proxy.ts` (Next.js 16 middleware) | Per-request nonce injected into CSP; `strict-dynamic` with no `unsafe-inline`; JSON-LD served via route rather than inline script |
| Rate limiting | In-memory sliding window | No Redis dependency; per-Fluid-Compute-instance trade-off documented; reuses `slidingWindow()` primitive across routes |
| Cost control | rolling-cost-cap | 3x rolling-median anomaly cap + $1 absolute ceiling; records cost even when tripped so the monthly total stays accurate |

## Routes

| Route | Method | What it does |
|---|---|---|
| `/` | GET | Landing + extraction UI |
| `/api/extract-stream` | POST (multipart) | What the single-file upload on the live page actually calls. Same `pdf` form field, streamed back as SSE so field values appear as they are extracted |
| `/api/extract` | POST (multipart) | `pdf` form field (PDF or image: JPG, PNG, GIF, WebP) returns an `ExtractResponse` JSON in one response. Used for batch and by any API client |
| `/api/csv` | POST (JSON) | `{invoices, format: "summary" \| "line_items"}` returns a CSV download |
| `/api/webhook` | POST (JSON) | `{webhook_url, invoice, verbose?}` POSTs to your URL |
| `/robots.txt`, `/sitemap.xml`, `/schema.jsonld` | GET | SEO surfaces |

Every API response carries a `correlation_id` (UUID v4) for log lookups. Errors are typed; the discriminated union lives in `src/lib/errors.ts`.

## Getting Started

```bash
cp .env.example .env.local
# paste your Anthropic API key into .env.local
npm install
npm run dev
```

Open http://localhost:3000 and drop a PDF.

## File layout

Every tracked source file outside the eval fixtures, because a partial tree is
worse than none: an earlier version of this listing was missing fifteen files,
including both November features, so nothing in the Features list above could be
found from it. The 150 fixture directories under `scripts/eval/fixtures/` are two
JSON files each and are left out deliberately; `scripts/eval/fixtures/README.md`
describes their shape.

```
src/
├── app/
│   ├── page.tsx                      Upload UI + reasoning tooltips
│   ├── batch-view.tsx                Multi-file results table
│   ├── results-view.tsx              Single-invoice result + field tooltips
│   ├── layout.tsx                    Metadata, OG, Twitter, JSON-LD link
│   ├── globals.css                   :focus-visible ring + reduced-motion guard
│   ├── not-found.tsx                 404
│   ├── opengraph-image.tsx           Generated OG image
│   ├── robots.ts, sitemap.ts         SEO surfaces
│   ├── api/extract-stream/route.ts   SSE path the live page uses
│   ├── api/extract/route.ts          One-shot: PDF text via pdf-parse, or image via Claude vision
│   ├── api/csv/route.ts              Invoice JSON to CSV (summary or line items)
│   ├── api/webhook/route.ts          Invoice JSON to POST at a user URL
│   └── schema.jsonld/route.ts        SoftwareApplication structured data
├── components/
│   ├── error-state.tsx               ErrorState for all 10 error categories
│   ├── pdf-preview.tsx               Canvas-rendered PDF + bbox highlight overlay
│   ├── pdfjs-dist-webpack.d.ts       Types for the legacy canvas build
│   ├── extraction-status.tsx         Per-field progress during streaming
│   ├── preview-card.tsx              Thumbnail + filename per queued file
│   ├── custom-fields-manager.tsx     Define extra fields at runtime
│   ├── privacy-section.tsx           Zero-retention copy block (landing + results)
│   ├── loom-embed.tsx                Demo video
│   ├── tellsight-cta.tsx             Cross-link to the related project
│   └── upgrade-browser-notice.tsx
├── lib/
│   ├── claude.ts                     System prompt + Zod schema + extractInvoice()
│   │                                 (key order is load-bearing, guarded by
│   │                                 claude-schema-order.test.ts)
│   ├── claude-stream.ts              SSE encoder + partial-field parser
│   ├── pdf.ts                        pdf-parse wrapper with typed errors
│   ├── validate.ts                   Cross-field validation
│   ├── csv.ts                        Summary + line-item CSV formatters
│   ├── errors.ts                     ExtractionErrorCode union + toErrorResponse
│   ├── log.ts                        Structured correlation-ID logger (allowlist)
│   ├── cost.ts                       Rolling-median cost ceiling
│   ├── rate-limit.ts                 Sliding-window limiter
│   ├── limits.ts                     Size and page ceilings in one place
│   ├── ssrf-guard.ts                 Blocks webhook URLs pointing at private ranges
│   ├── custom-fields.ts              Runtime field definitions to schema
│   └── site.ts                       Canonical URL helper
└── proxy.ts                          Next.js 16 middleware: nonce CSP, HSTS

scripts/
├── eval/
│   ├── runner.ts                     Scores the corpus, writes the run JSON
│   ├── score.ts                      Field-level comparison rules
│   ├── score.test.ts                 Unit tests for those rules
│   ├── report.ts                     Renders a run into the README's table
│   ├── types.ts                      Shared shapes for a run and a fixture
│   ├── generate-synthetic.ts         Builds the fixture PDFs from expected.json
│   ├── probe-fixture.ts              Samples one fixture repeatedly for a real rate
│   ├── corpus-fingerprint.ts         Hashes the corpus so a run names what it scored
│   └── fixtures/                     150 fixtures, expected.json + meta.json each
├── git-hooks/pre-push                Runs lint and tests before a push
├── banner.mjs                        Generates the README's social banner
├── copy-pdf-worker.mjs               postinstall: vendors the pdf.js worker
├── sample-pdf.mjs                    Builds the sample invoice the app offers
├── scanned-fixture.mjs               Renders a fixture as a scan for the OCR path
├── screenshots.mjs                   Captures the README screenshots
└── test-ocr-fallback.mjs             Exercises the OCR path against a scan
```

## Signature aesthetic

InvoiceFlow uses a **Ledger Paper** design system: paper-white canvas (`#FAFAF6`), ink-navy accent (`#0C2D5C`), and JetBrains Mono for all extracted values. A 28px ruled-grid background evokes a legal pad, and legal-pad yellow (`#FFF5B8`) is reserved for source-highlight hover and used nowhere else.

## Design decisions worth calling out

Each of these has a longer write-up as an ADR in [`docs/adr/`](docs/adr/) covering context, alternatives considered, and consequences accepted.

### Per-field confidence and reasoning

Every extracted field is a `{value, confidence, reasoning}` tuple. Hover or focus a field to see the source-cited reasoning. The tooltip is keyboard-accessible (Tab to reveal, Escape to dismiss) and wired to the field via `aria-describedby`.

### Click-to-highlight

Hover or focus any extracted field and the source region in the original document is highlighted. Image inputs and PDF inputs both work, by different paths. For images, Claude vision is asked to prefix every reasoning string with a `[bbox: x, y, w, h]` tag in normalized 0..1 coordinates; the client parses the prefix off and overlays an indigo box on the source region. For PDFs, the file renders to a `<canvas>` via PDF.js, `getTextContent()` provides per-text-item positions, and the client substring-matches each extracted field's value against those positions to derive the same overlay coordinates. PDF.js is lazy-loaded only after a successful extraction (~600KB chunk; absent on the landing-page bundle). On older iOS Safari versions where the legacy build's iterator-helper polyfills don't reach, the component degrades gracefully: the source PDF stays visible via the browser's native PDF viewer, the highlight overlay is silently disabled. That fallback was established against pdfjs-dist v5 on real devices and has not been re-tested since the bump to v6, so it may now be unnecessary rather than load-bearing.

### Inline editing

Click any field value in the results panel to swap the display for an input. Money fields parse to numbers via `parseFloat`, dates and strings save as-is, Enter or blur commits, Escape cancels. CSV export and webhook fire use the edited values, not the original extraction. State resets when a new file is uploaded.

### Two-pass validation

Claude flags cross-field issues during extraction. A deterministic pass in `lib/validate.ts` runs independently and merges its findings. Either alone misses things the other catches.

### Zero retention

No database, no auth, no content logging. Uploaded PDFs process in memory within a single Vercel Function execution. The structured logger in `src/lib/log.ts` constrains payloads to the sixteen keys enumerated on `StructuredPayload`, plus the `correlation_id` it binds itself. Fifteen of those values are numbers or fixed strings. The exception is `note`, a free-form string used for operator diagnostics such as a malformed `MONTHLY_BUDGET_USD` value or a retry reason; no call site passes extracted content through it. Field values and PDF bytes never reach the log stream.

### Typed error taxonomy

Ten error codes (`corrupt-PDF`, `oversized-PDF`, `non-PDF`, `not-an-invoice`, `model-API-failure`, `rate-limited`, `extraction-timeout`, `cost-budget-exceeded`, `monthly-budget-exhausted`, `pdf-reader-unavailable`) each map to a user-readable title, cause, and next-step copy via the shared `ErrorState` component. Raw 5xx responses never reach the client. Adding a new error path is a `Record<...>`-typed change that won't compile if you forget any of the three places it has to be wired.

### Strict nonce-based CSP

`src/proxy.ts` generates a per-request nonce, sets the CSP header, and ships HSTS, Referrer-Policy, X-Content-Type-Options, and Permissions-Policy alongside it. No `'unsafe-inline'`. JSON-LD structured data is served at a dedicated `/schema.jsonld` route rather than as an inline `<script>`, because the strict CSP would block it.

### WCAG 2.1 AA baseline

Keyboard-operable everywhere, `aria-live` status updates during extraction, icon and text status indicators (color is never the only signal), `prefers-reduced-motion` honored globally, focus rings visible on every interactive element.

### Universal CSV schema

One schema, two row shapes: summary gives one row per invoice, line-items repeats the invoice columns across one row per item. RFC 4180 quoting, CRLF line endings, ISO-8601 dates, numeric money, and UTF-8 with a byte-order mark, because Excel on Windows reads a mark-less UTF-8 file as Windows-1252 and turns an accented vendor name into mojibake.

### Prompt caching

The system prompt is 2,859 characters, roughly 714 tokens, and carries `cache_control: { type: "ephemeral" }`. Whether that creates a cache entry is not something this repo has measured. `claude-sonnet-4-6` has a 1,024-token minimum cacheable prefix, and a prompt below it is processed without caching and without an error, so the breakpoint may be inert. The prefix spans system plus tools, so the output schema the SDK appends may carry it over the line; that is the part nobody has checked. `cost.ts` prices `cache_creation_input_tokens` and `cache_read_input_tokens` correctly but nothing asserts either is non-zero, which is exactly how Anthropic says to detect a prompt that was not cached.

### Structured output

`messages.parse()` plus `zodOutputFormat(InvoiceExtractionSchema)` validates Claude's response against the Zod schema inside the SDK. No hand-rolled JSON parsing or defensive type guards scattered through the codebase.

### Cost and retry safety

90-second Claude timeout, max 2 retries with exponential backoff, 3× rolling-median cost ceiling, and an absolute first-request guard. Constants and roles in the table below.

## Why Claude

I picked Claude as the reader rather than building OCR plus rules because:

1. An invoice's structure (vendor name vs line item vs grand total) requires understanding what an invoice *is*, not just transcribing characters. Frontier LLMs do this without training data or per-layout rules.
2. `messages.parse(...)` with `zodOutputFormat(InvoiceExtractionSchema)` validates the response against a Zod schema inside the SDK. Malformed output throws at the SDK boundary, so the rest of the codebase can trust the shape.
3. Each field comes back with its own reasoning string citing the source text. The tooltip UI is a thin renderer; the credibility comes from the model.
4. Prompt caching is supported via `cache_control`. The system prompt is identical on every request, so cached tokens dominate after the first call.
5. Confidence and cross-field flags come from the same call. No second model, no ensembling.

Alternatives considered:

| Option | Why not |
|---|---|
| OCR only (Tesseract, AWS Textract) | Returns characters. Structure inference still requires a second model or hand-written rules. |
| Regex over extracted text | Breaks on every new invoice layout. Maintenance grows without bound. |
| Fine-tuned extraction model | Needs labeled data and an ML ops loop. Out of scope for this scale. |
| Other frontier LLMs (GPT-4 class, Gemini) | Quality is comparable. Anthropic's Zod output helper and ephemeral caching tipped the call. The model is env-swappable via `CLAUDE_MODEL`; the rest of the pipeline is vendor-neutral at the JSON-schema seam. |

## Cost model

Per-extraction cost for a typical single-page invoice (~1,500 input tokens, ~800 output tokens):

| Model | Input $/MTok | Output $/MTok | Per extraction | Steady state with caching |
|---|---|---|---|---|
| `claude-haiku-4-5` | $1 | $5 | ~ $0.006 | ~ $0.005 |
| `claude-sonnet-4-6` (default) | $3 | $15 | ~ $0.017 | ~ $0.014 |
| `claude-opus-4-7` | $15 | $75 | ~ $0.083 | ~ $0.070 |

Sonnet 4.6 is the default because it handles the long tail (handwritten receipts, multi-page statements, non-English invoices) where Haiku tends to flag low confidence. Opus is available via `CLAUDE_MODEL` when the extra accuracy is worth roughly 5× the spend.

### Defense in depth

Defined in `src/lib/claude.ts` and `src/lib/cost.ts`:

| Guard | Value | Role |
|---|---|---|
| `EXTRACTION_MAX_TOKENS` | 4096 | Hard cap on output tokens per request |
| `EXTRACTION_MAX_RETRIES` | 2 | Transient failures retry twice with exponential backoff, then surface `model-API-failure` |
| `EXTRACTION_TIMEOUT_MS` | 90,000 | `AbortSignal.timeout`; slow calls fail as `extraction-timeout` |
| `ABSOLUTE_CEILING_USD` | $1.00 | Single extractions above this abort as `cost-budget-exceeded`. Catches the very first request before any history exists. |
| `CAP_MULTIPLIER × rolling median` | 3× | Once `MIN_SAMPLES` extractions are on record, requests above 3× the median abort. Catches layout explosions, prompt-injection that balloons output, or misconfigured prompts. |
| `MIN_SAMPLES` | 5 | Samples required before the median layer arms. Below it only the absolute ceiling applies, so one cheap first extraction cannot set a hair-trigger baseline for the next. |

`cost_usd` prices cache writes at 1.25× and cache reads at 0.1× the input rate, the same way Anthropic bills them. Counting only uncached `input_tokens` would subtract the cached prefix from every request, and since that prefix is the same for all of them, dropping it inflates the ratio between two ordinary invoices. The median layer compares ratios, so it would abort real extractions while believing it had caught an anomaly.

Every request emits one structured JSON log line including `cost_usd`, `retry_count`, `pdf_size_bytes`, and `pdf_num_pages`. Operators can eyeball the distribution in Vercel logs without standing up a dashboard.

## Extraction accuracy

Measured, not asserted. `npm run eval` runs 150 ground-truth invoices through the real
extraction path and scores nine fields each against `expected.json`; `npm run eval:report`
writes the result to [`eval-results/accuracy-table.md`](eval-results/accuracy-table.md) and
the per-failure detail to [`eval-results/failures.md`](eval-results/failures.md). Both files
are generated, never hand-edited.

| Metric | Value |
|---|---|
| Invoice pass rate | 100.0% (150/150) |
| Field accuracy | 100.0% (1350/1350) |

One sample per invoice, and `temperature` is not pinned (the API refuses it
alongside structured output), so a clean sweep is weaker evidence than it looks:
if each invoice independently passed 99% of the time, a 150/150 run would still
happen about 22% of the time. Read it as "no fixture failed on this run" rather
than as a per-invoice success rate. `scripts/eval/probe-fixture.ts` samples a
single fixture repeatedly when a specific one needs a real rate.

All nine scored fields pass on every fixture, and two separate changes got it there. Only one
of them is an extraction improvement, so they are worth keeping apart. 35 fixtures had a printed
subtotal that disagreed with their own line items, because `subtotal` and `lineItems` were
authored as independent fields; reconciling them stopped those fixtures scoring a transcription
of their own arithmetic error as correct, which is a corpus fix. s074 started being answered
correctly, which is a schema fix.

s074 is kept as the one deliberate mismatch so critical rule 9 in `EXTRACTION_SYSTEM_PROMPT` has
something to exercise: report the figure the document prints, never one you calculate. It prints
641.60 where its two items sum to 593.60, and the printed figure is the one consistent with the
printed tax and total. Rule 9 fixed two sibling fixtures and broke none across all 1,350 field
comparisons, but left s074 a coin flip.

What closed it was key order rather than wording. Key order is generation order in structured
output, so `{ value, confidence, reasoning }` had the model emit the number and then justify it:
one sample returned 593.60 with reasoning reading "the rule says report what the document prints.
Printed subtotal is 641.60." The reasoning reaches the right answer and the value field already
holds the wrong one. Reversed to reasoning-first, s074 went 4 of 10 to 10 of 10, Fisher
p = 0.0108. One fixture and one model, so the claim is that the ordering matters here, not a
general effect size.

The corpus costs about $1.40 to run, roughly a cent an invoice.

The run does not happen in CI. It costs money and calls a live API, so it is a release-time
check rather than a per-commit one.

## How this was built

AI assistance was used. That is worth saying because the work here is not the extraction call, which is short, it is everything constraining what comes back from it.

**The model is not trusted to return a shape.** A Zod schema is enforced at the SDK boundary, so a response that does not parse never reaches application code. Ten error codes in `src/lib/errors.ts` each map to a title and a next step through `Record<...>` types, which means adding an error path does not compile until all three places are wired. Webhook URLs go through `src/lib/ssrf-guard.ts` before anything is posted to them, because a user-supplied URL plus a server-side request is an SSRF primitive whatever the model does.

**The one real finding came from distrusting a passing result.** The eval swept 150 of 150, and the honest reading of that is in Extraction accuracy above: one sample per invoice and no pinned temperature, so a clean sweep would still happen about 22% of the time if each fixture only passed 99% of the time. Probing the one deliberately-ambiguous fixture repeatedly is what surfaced the key-order effect, that `{ value, confidence, reasoning }` makes the model emit a number and then rationalise it. That is in `src/lib/claude.ts:16` with the sample that proved it, and it moved one fixture from 4 of 10 to 10 of 10 at Fisher p = 0.0108. It is also sized honestly there: one fixture and one model, so the claim is that ordering matters here, not an effect size anyone should generalise.

**What I changed about my own process.** The eval runs on a weekly schedule rather than per commit, because it costs money and calls a live API: `.github/workflows/weekly-eval.yml` is a Monday cron plus `workflow_dispatch`. The `ANTHROPIC_API_KEY` secret is set, so the preflight passes and the first scheduled run lands on the next Monday. A run costs about $1.40 across the 150 fixtures, and it opens an issue only when three or more fail, because with one sample per invoice and no pinned temperature one or two failures is inside what a clean system produces by chance.

## Known limitations

A few honest gaps:

- **No persistence.** Zero retention is a feature, but any workflow needing history or resume-on-failure has to be rebuilt on top.
- **In-memory rate limiter and cost history.** Per Fluid Compute instance, not globally shared. The 20/hr extract cap is effectively 20/hr × instance count under horizontal scale. Migration target is Redis or Vercel KV.
- **Scanned-PDF support routes through Claude vision, not local OCR.** When `pdf-parse` returns no text layer, the raw PDF is sent to Claude as a `document` content block. This keeps the pipeline single-vendor (no Tesseract/Textract dependency) and gets you ~5-10x the cost of a digital extraction. Handwriting accuracy depends on Claude vision's quality; some scrawled receipts will still come back with low confidence flags.
- **Model pricing is hard-coded in `src/lib/cost.ts`.** Adding a new model means adding a pricing row, or the anomaly cap silently fails open. Documented in the file header.
- **JSON-LD served at `/schema.jsonld`, not inline.** Google prefers inline `<script type="application/ld+json">`; linked structured data is best-effort across crawlers.
- **The corpus fingerprint hashes `expected.json` only, so it cannot see a fixture that stops running.** That is the right choice for catching ground-truth drift and it is blind to the other failure: `001-sample` was skipped for a missing PDF for ten days while the fingerprint matched and both drift guards stayed green. The generator copies it into place now, but nothing asserts the number of fixtures scored against the number on disk.
- **The CSV is a generic schema, not a vendor one, and no third-party import has ever been tested.** The columns are this app's own field names (`invoice_number`, `vendor_name`), not the headers QuickBooks Online or Xero expect, so either one needs its column-mapping step. The README claimed for months that both importers took the file directly, and the two formats were labelled QuickBooks and Xero when what actually differs between them is row granularity.
- **Unit and integration tests cover library and route handlers.** Sixteen Vitest files totalling 179 tests, every one under `src/` or `scripts/`: `cost.ts` (38), `validate.ts` (20), `claude-stream.ts` (17), `ssrf-guard.ts` (13), the eval scorer (15), `csv.ts` (12), `errors.ts` (9), `rate-limit.ts` (9), `pdf.ts` (8), `proxy.ts` (4), and all four route handlers (`webhook` 9, `csv` 6, `extract` 3, `extract-stream` 3), plus the schema key-order guard (4) and the credit-exhaustion classifier (9). No end-to-end coverage of the upload flow: Playwright is a devDependency and no spec files exist.
- **Line coverage is 66.66% and branch coverage 48.68%**, measured 2026-12-01 and now enforced as a ratchet in `vitest.config.ts`, so a real drop fails CI while instrumentation variance does not. The gap is concentrated exactly where the SDK is mocked: `claude.ts` sits at 19.8% and `claude-stream.ts` at 53.8%, so request building and streaming get far less exercise than the pure logic around them. `@vitest/coverage-v8` had been a devDependency nothing ever invoked, so until now the number existed and nothing could see it.

## Deploy

```bash
npx vercel          # preview
npx vercel --prod   # production
```

Required env: `ANTHROPIC_API_KEY`. Optional: `CLAUDE_MODEL` (default `claude-sonnet-4-6`), `SITE_URL`, `MONTHLY_BUDGET_USD` (default 25). See `.env.example`. The 25 MB PDF size cap and 3.5 MB image cap are `MAX_PDF_BYTES` and `MAX_IMAGE_BYTES` in `src/lib/limits.ts`.

## Related project

[**Tellsight**](https://github.com/coreystevensdev/tellsight) applies the same Claude + privacy-first approach to interpreting business data rather than extracting it. The two compose: InvoiceFlow turns PDF invoices into CSVs; Tellsight reads CSVs and explains what's in them.

## License

[MIT](LICENSE)
