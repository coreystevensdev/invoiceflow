# Engineering reference

Implementation details, evaluation methodology and limitations. See the [project README](../README.md) for an overview, setup and the demo.

## Request flow

```mermaid
sequenceDiagram
    participant Browser
    participant Vercel Function
    participant Anthropic API

    Browser->>Vercel Function: POST /api/extract (one-shot or batch)
    Vercel Function->>Vercel Function: rate-limit by IP
    Vercel Function->>Vercel Function: detect type from MIME + magic bytes
    Note over Vercel Function: Digital PDF -> pdf-parse -> text<br/>scanned PDF or image -> vision input
    Vercel Function->>Anthropic API: messages.create(sys+user)
    Note over Anthropic API: Text, document or image content block<br/>prompt caching requested; effectiveness unmeasured<br/>Zod schema enforced at SDK boundary
    Anthropic API-->>Vercel Function: JSON text, usage
    Vercel Function->>Vercel Function: post-call cost anomaly check
    Vercel Function->>Vercel Function: Zod parse, deterministic flags + merge
    Vercel Function->>Vercel Function: log usage by correlation id
    Vercel Function-->>Browser: JSON + correlation id
```

The diagram shows the one-shot endpoint. The single-file UI uses `/api/extract-stream`, which streams provisional fields and validates the completed JSON with Zod. Both use the same base schema. A deterministic validation pass checks the extracted fields and merges its findings with the model's own flags.

## Routes

| Route | Method | What it does |
|---|---|---|
| `/` | GET | Landing page and extraction UI |
| `/api/extract-stream` | POST (multipart) | What the single-file upload on the live page calls. Takes a `pdf` form field and streams back SSE, so field values appear as they are extracted |
| `/api/extract` | POST (multipart) | Takes the same `pdf` form field (PDF, JPG, PNG, GIF or WebP) and returns one `ExtractResponse` JSON. Used for batches and by any API client |
| `/api/csv` | POST (JSON) | `{invoices, format: "summary" \| "line_items"}` returns a CSV download. Takes 100 invoices and ten different custom fields at most |
| `/api/webhook` | POST (JSON) | `{webhook_url, invoice, verbose?}` POSTs the invoice to your URL |
| `/robots.txt`, `/sitemap.xml`, `/schema.jsonld` | GET | Search engine files |

The extraction, CSV and webhook handlers set an `X-Correlation-Id` response header (UUID v4) for log lookups, and JSON responses carry a `correlation_id` where it applies. Errors are typed; the discriminated union lives in `src/lib/errors.ts`.

## File layout

Selected application and evaluation files. The 150 fixture directories are omitted; the [fixture README](../scripts/eval/fixtures/README.md) describes their layout.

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
│   ├── error-state.tsx               ErrorState for all 13 error categories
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
│   ├── sse.ts                        Reads the extraction stream on the page
│   ├── limits.ts                     Upload size limits, for the page and both routes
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
├── copy-pdf-worker.mjs               postinstall: vendors the pdf.js worker
├── sample-pdf.mjs                    Builds the sample invoice the app offers
├── scanned-fixture.mjs               Renders a fixture as a scan for the OCR path
├── screenshots.mjs                   Retakes the README's picture
└── test-ocr-fallback.mjs             Exercises the OCR path against a scan
```

## Design system

InvoiceFlow uses a **Ledger Paper** design system: paper-white canvas (`#FAFAF6`), ink-navy accent (`#0C2D5C`), and JetBrains Mono for all extracted values. A 28px ruled-grid background evokes a legal pad, and legal-pad yellow (`#FFF5B8`) is reserved for source-highlight hover and used nowhere else.

## Design decisions

Each of these has a longer write-up as an ADR in [`docs/adr/`](adr/) covering context, alternatives considered, and consequences accepted.

### Per-field confidence and reasoning

Standard scalar fields use `{reasoning, confidence, value}`; vendor and line items have their own object shapes. Source reasoning and confidence are model-generated, not independently verified or calibrated. Hover or focus a field to see the source-cited reasoning. The tooltip is keyboard-accessible (Tab to reveal, Escape to dismiss) and wired to the field via `aria-describedby`.

### Click-to-highlight

Hover or focus any extracted field and the source region in the original document is highlighted. Image inputs and PDF inputs both work, by different paths. For images, Claude vision is asked to prefix every reasoning string with a `[bbox: x, y, w, h]` tag in normalized 0..1 coordinates; the client parses the prefix off and overlays an indigo box on the source region. For PDFs, the file renders to a `<canvas>` via PDF.js, `getTextContent()` provides per-text-item positions, and the client substring-matches each extracted field's value against those positions to derive the same overlay coordinates. PDF.js is lazy-loaded only after a successful extraction (~600KB chunk; absent on the landing-page bundle). On older iOS Safari versions where the legacy build's iterator-helper polyfills don't reach, the component degrades gracefully: the source PDF stays visible via the browser's native PDF viewer, the highlight overlay is silently disabled. That fallback was established against pdfjs-dist v5 on real devices and has not been re-tested since the bump to v6, so it may now be unnecessary rather than load-bearing.

### Inline editing

Click any field value in the results panel to swap the display for an input. Money fields parse to numbers via `parseFloat`, dates and strings save as-is, Enter or blur commits, Escape cancels. CSV export and webhook fire use the edited values, not the original extraction. State resets when a new file is uploaded.

### Two-pass validation

Claude flags cross-field issues during extraction. A deterministic pass in `lib/validate.ts` runs independently and merges its findings. Either alone misses things the other catches.

### Application data retention

No application database, authentication or stored invoice history. This describes application behavior, not the model provider's retention policy; webhook forwarding sends invoice data to the selected destination. Uploaded PDFs process in memory within a single Vercel Function execution. The structured logger in `src/lib/log.ts` constrains payloads to the sixteen keys enumerated on `StructuredPayload`, plus the `correlation_id` it binds itself. Fifteen of those values are numbers or fixed strings. The exception is `note`, a free-form string used for operator diagnostics such as a malformed `MONTHLY_BUDGET_USD` value or a retry reason; no call site passes extracted content through it. Field values and PDF bytes never reach the log stream.

### Typed error taxonomy

Thirteen error codes (`corrupt-PDF`, `oversized-PDF`, `non-PDF`, `invalid-custom-fields`, `not-an-invoice`, `invoice-too-long`, `model-API-failure`, `model-credits-exhausted`, `rate-limited`, `extraction-timeout`, `cost-budget-exceeded`, `monthly-budget-exhausted`, `pdf-reader-unavailable`) each map to a user-readable title, cause, and next-step copy via the shared `ErrorState` component. Raw 5xx responses never reach the client. Adding a new error path is a `Record<...>`-typed change that won't compile if you forget any of the three places it has to be wired.

### Strict nonce-based CSP

`src/proxy.ts` generates a per-request nonce, sets the CSP header, and ships HSTS, Referrer-Policy, X-Content-Type-Options, and Permissions-Policy alongside it. Production scripts use nonce-based CSP without `'unsafe-inline'`; development styles allow it. JSON-LD structured data is served at a dedicated `/schema.jsonld` route rather than as an inline `<script>`, because the strict CSP would block it.

### Webhook safety

`src/lib/ssrf-guard.ts` accepts only `http` and `https` URLs and refuses any host that resolves to a private or reserved address. The same check runs again when the connection opens, so a DNS answer that changes in between is caught. The webhook route doesn't follow redirects.

### Accessibility features (WCAG 2.1 AA target)

Keyboard navigation, `aria-live` status updates during extraction, icon and text status indicators (color is never the only signal), `prefers-reduced-motion` honored globally, visible focus rings. These features do not establish full WCAG conformance.

### Universal CSV schema

One schema, two row shapes: summary gives one row per invoice, line-items repeats the invoice columns across one row per item. RFC 4180 quoting, CRLF line endings, ISO-8601 dates, numeric money, and UTF-8 with a byte-order mark, because Excel on Windows reads a mark-less UTF-8 file as Windows-1252 and turns an accented vendor name into mojibake. Custom fields become extra columns at the end, headed with the name the user typed. Text that starts with `=`, `+`, `-` or `@` gets a tab in front unless it's a plain number. A spreadsheet would run it as a formula otherwise, and whoever sent the invoice chose that text. The same goes for text after a semicolon or a line break inside a cell, even behind a quote or a space. Excel starts a new cell there in countries that write decimals with a comma, and the quotes around the text don't stop it.

### Prompt caching

The system prompt is 2,859 characters, roughly 714 tokens, and carries `cache_control: { type: "ephemeral" }`. Whether that creates a cache entry is not something this repo has measured. `claude-sonnet-4-6` has a 1,024-token minimum cacheable prefix, and a prompt below it is processed without caching and without an error, so the breakpoint may be inert. The prefix spans system plus tools, so the output schema the SDK appends may carry it over the line; that is the part nobody has checked. `cost.ts` prices `cache_creation_input_tokens` and `cache_read_input_tokens` correctly but nothing asserts either is non-zero, which is exactly how Anthropic says to detect a prompt that was not cached.

### Structured output

The one-shot path uses `messages.create()` with `zodOutputFormat` and a Zod schema (extended at runtime for custom fields), then parses the reply with that same format. The SDK's `messages.parse()` does both in one call, but it throws on a cut-off reply before the app can read what it cost. The streaming path uses `messages.stream()`, prompt-based JSON constraints built from the same schema and a partial JSON parser; the final output is validated with `InvoiceExtractionSchema.safeParse`. Intermediate fields are provisional.

Both paths then add the custom fields through `withCustomFields`, which reads only the ids that were asked for, so text on an invoice can't add a field of its own. Each answer is checked separately and keeps the name the user typed. The streaming path only asks for a type in the prompt, so a number field may come back as text ("AC-4451"), and an answer that is missing or malformed shows up empty instead of failing the invoice.

The page holds back a field that isn't finished and says so under it. The server refuses the whole upload over one bad field, so sending it would block the invoice too.

### Cost and retry safety

90-second Claude timeout, max 2 retries with exponential backoff, 3× rolling-median cost ceiling, and an absolute first-request guard. Constants and roles in the table below.

## Why Claude

The project uses Claude instead of OCR plus rules for these design reasons:

1. An invoice's structure (vendor name vs line item vs grand total) requires understanding what an invoice *is*, not just transcribing characters. A general-purpose model avoids training a project-specific extraction model or maintaining per-layout rules.
2. `zodOutputFormat(InvoiceExtractionSchema)` has the API hold the reply to a Zod schema, and its `parse` throws on anything malformed, so the rest of the codebase can trust the shape.
3. Each field comes back with its own reasoning string citing the source text. The tooltip displays model-generated evidence for human review; schema validation does not establish factual correctness.
4. Prompt caching is supported via `cache_control`. The system prompt requests ephemeral caching, but cache hits and savings are not established.
5. Confidence and cross-field flags come from the same call. No second model, no ensembling.

Alternatives considered:

| Option | Why not |
|---|---|
| OCR only (Tesseract, AWS Textract) | Returns characters. Structure inference still requires a second model or hand-written rules. |
| Regex over extracted text | Breaks on every new invoice layout. Maintenance grows without bound. |
| Fine-tuned extraction model | Needs labeled data and an ML ops loop. Out of scope for this scale. |
| Other frontier LLMs (GPT-4 class, Gemini) | Not benchmarked here. Anthropic's Zod output helper and caching support were selection factors. `CLAUDE_MODEL` changes the Anthropic model, not the provider. |

## Cost model

Illustrative estimated per-extraction cost for a single-page invoice (~1,500 input tokens, ~800 output tokens), using repository-configured rates, not a live pricing quote. Caching estimates are hypothetical, not measured:

| Model | Input $/MTok | Output $/MTok | Per extraction | Steady state with caching |
|---|---|---|---|---|
| `claude-haiku-4-5` | $1 | $5 | ~ $0.006 | ~ $0.005 |
| `claude-sonnet-4-6` (default) | $3 | $15 | ~ $0.017 | ~ $0.014 |
| `claude-opus-4-7` | $15 | $75 | ~ $0.083 | ~ $0.070 |

Sonnet 4.6 is the default and the model used in the committed evaluation. Haiku and Opus are configurable alternatives; the repository does not establish comparative accuracy for these models. The configured Opus rates are five times Sonnet's.

### Defense in depth

Defined in `src/lib/claude.ts` and `src/lib/cost.ts`:

| Guard | Value | Role |
|---|---|---|
| `EXTRACTION_MAX_TOKENS` | 4096 | Hard cap on output tokens per request. A reply that reaches it is cut off and fails as `invoice-too-long` |
| `EXTRACTION_MAX_RETRIES` | 2 | Transient failures retry twice, then surface `model-API-failure`. The wait is Anthropic's `retry-after` if it sent one, otherwise exponential backoff. The SDK's own retries are off, because they multiplied these |
| `EXTRACTION_TIMEOUT_MS` | 90,000 | `AbortSignal.timeout`; slow calls fail as `extraction-timeout` |
| `ABSOLUTE_CEILING_USD` | $1.00 | After the API call, results above this cost are rejected as `cost-budget-exceeded`, even before history is available. |
| `CAP_MULTIPLIER × rolling median` | 3× | Once `MIN_SAMPLES` extractions are on record, observed costs above 3× the median trigger result rejection. This detects unusually expensive calls after usage is incurred. |
| `MIN_SAMPLES` | 5 | Samples required before the median layer arms. Below it only the absolute ceiling applies, so one cheap first extraction cannot set a hair-trigger baseline for the next. |

`cost_usd` prices cache writes at 1.25× and cache reads at 0.1× the input rate, the same way Anthropic bills them. Counting only uncached `input_tokens` would subtract the cached prefix from every request, and since that prefix is the same for all of them, dropping it inflates the ratio between two ordinary invoices. The median layer compares ratios, so it would abort real extractions while believing it had caught an anomaly.

Extraction logs include available usage, retry and document-size metadata, correlated by request ID. Every reply that arrives counts toward the month, including one that was cut off or didn't fit the schema, because Anthropic bills for those too. A call that times out, loses its connection partway through a streamed reply, or is dropped because the person left never reports its full usage. It counts as the longest reply it was allowed, 4,096 tokens, plus its input: the real figure if the stream had started, a median call if not. That is meant to err high. A very long scan can still cost more than its estimate. Monthly checks are instance-local and do not reserve funds; neither cost check guarantees a hard global spending ceiling.

## Extraction accuracy

The committed November 22, 2026 run (`claude-sonnet-4-6`, fingerprint `2d964d0d2d0d`) covers 150 invoices. `npm run eval` runs generated or supplied ground-truth invoices through the real
extraction path and scores nine fields each against `expected.json`; `npm run eval:report`
writes the result to [`eval-results/accuracy-table.md`](../eval-results/accuracy-table.md) and
the per-failure detail to [`eval-results/failures.md`](../eval-results/failures.md). Both files
are generated, never hand-edited. The [scorer](../scripts/eval/score.ts) uses normalized string and date comparisons and a numeric tolerance of 0.01. A value extracted where the invoice prints nothing counts as wrong. Line items, source-evidence accuracy and confidence calibration are outside the nine-field score.

149 of the 150 fixtures reach Claude as the text in `invoice.txt`, all in one layout; only `001-sample` goes through `pdf-parse`. No scan or photo is scored, and neither is the streaming route the page uses for a single file. 50 of the 1,350 expected values are blank because the invoice prints nothing there (43 PO numbers and 7 due dates). Until December 26, 2026 the scorer passed any answer in those, so 1,300 comparisons carry the recorded result and those of the runs described below. Only an earlier run, from November 12, still has its answers on disk. Under the stricter rule it scores the same 150/150, with all 50 left blank.

| Metric | Value |
|---|---|
| Invoice pass rate | 100.0% (150/150) |
| Field accuracy | 100.0% (1350/1350) |

Each run takes one sample per invoice, and `temperature` is not pinned (the API refuses it
alongside structured output), so one clean sweep is weaker evidence than it looks: if each
invoice independently passed 99% of the time, a 150/150 run would still happen about 22% of
the time. Seven full runs between November 22 and December 21, 2026 all scored 150/150, and
that extractor would manage seven in a row about 3 times in 100,000. The repeat settles how
steady the result is on these fixtures and says nothing about other layouts.
`scripts/eval/probe-fixture.ts` samples a single fixture repeatedly when a specific one needs
a real rate.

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

The paid live-model evaluation is separate from per-commit CI. Generate synthetic fixture PDFs with `npm run eval:generate` before running it.

## Configuration and deploy

```bash
npx vercel          # preview
npx vercel --prod   # production
```

`ANTHROPIC_API_KEY` is required. `CLAUDE_MODEL` (default `claude-sonnet-4-6`), `MODEL_PRICING_USD`, `SITE_URL` and `MONTHLY_BUDGET_USD` (default 25 per instance) are optional, and `.env.example` describes each one. PDFs are capped at 4 MB, because Vercel refuses a request over 4.5 MB before this code runs, and images at 3.5 MB. `src/lib/limits.ts` sets both.

## Verification and ongoing evaluation

AI-assisted development was used. The one-shot schema boundary, final streaming validation, typed error mapping, and webhook SSRF safeguards are implemented in the linked source files. The schema order regression is guarded by [a unit test](../src/lib/claude-schema-order.test.ts); the fixture-specific experiment above is the evidence for the ordering choice.

The [weekly evaluation workflow](../.github/workflows/weekly-eval.yml) is configured for Mondays at 09:30 UTC and manual dispatch. It checks for an API key, generates fixtures, runs the paid evaluation and uploads the tables along with every answer the model gave, so a new scoring rule can be tried on an old run. It opens an issue when three or more executed fixtures fail. This operational threshold is a monitoring heuristic, not a statistical guarantee. Current secret availability and future runs are not guaranteed.

## Known limitations

- **No application persistence.** Workflows needing invoice history or resume-on-failure require additional storage.
- **In-memory rate limiter and cost history.** Per Fluid Compute instance, not globally shared. The 20/hr extract cap is effectively 20/hr × instance count under horizontal scale. Migration target is Redis or Vercel KV.
- **Scanned-PDF support routes through Claude vision, not local OCR.** When `pdf-parse` finds no text on any page, or no text on some pages of a file that contains pictures, the raw PDF is sent to Claude as a `document` content block. This keeps the pipeline single-vendor (no Tesseract/Textract dependency) and costs more than a digital extraction: about $0.02 a scan by the estimate in `scripts/test-ocr-fallback.mjs`, against roughly a cent for a text invoice in the evaluation. Handwriting accuracy depends on Claude vision's quality; some scrawled receipts will still come back with low confidence flags. The check looks for pictures in the whole file, so a digital invoice with a logo and one blank page is sent as a scan too, and a scanned page that carries even a few words of real text, such as a stamped page number, still counts as read.
- **Model pricing requires configuration.** The built-in map in `src/lib/cost.ts` can be extended or overridden with `MODEL_PRICING_USD`. Both extraction routes reject unpriced models before calling Claude; malformed overrides fall back to the built-in map and log a diagnostic.
- **JSON-LD served at `/schema.jsonld`, not inline.** Google prefers inline `<script type="application/ld+json">`; linked structured data is best-effort across crawlers.
- **The corpus fingerprint hashes `expected.json` only, so it cannot see a fixture that stops running.** That is the right choice for catching ground-truth drift and it is blind to the other failure: `001-sample` was skipped for a missing PDF for ten days while the fingerprint matched and both drift guards stayed green. The generator copies it into place now, but nothing asserts the number of fixtures scored against the number on disk.
- **CSV uses a generic schema.** The columns use app-specific names (`invoice_number`, `vendor_name`); third-party accounting imports have not been tested and may require mapping. Summary and line-item formats differ by row granularity.
- **Unit and integration tests cover library and route handlers.** Twenty-two Vitest files totalling 298 tests, every one under `src/` or `scripts/`: `cost.ts` (38), `validate.ts` (32), `claude-stream.ts` (42), `ssrf-guard.ts` (13), the eval scorer (17), `csv.ts` (35), `custom-fields.ts` (9), `errors.ts` (11), `rate-limit.ts` (9), `pdf.ts` (12), `limits.ts` (4), `proxy.ts` (4), `sse.ts` (5), the error box (3), the several-files list (2), and all four route handlers (`webhook` 12, `csv` 8, `extract` 7, `extract-stream` 10, and 12 that send the same uploads through both extraction routes with a faked Claude), plus the schema key-order guard (4) and the credit-exhaustion classifier (9). No end-to-end coverage of the upload flow: Playwright is a devDependency and no spec files exist.
- **Line coverage is 89.50% and branch coverage 74.30%**, measured 2026-12-28 and enforced as a ratchet in `vitest.config.ts`, so a real drop fails CI while instrumentation variance does not. CI enforces thresholds of 89% lines, 73% branches, 87% statements and 90% functions. Those figures only count files a test loads. Counting every file under `src/`, coverage is 54.44% of lines and 45.95% of branches, because no test loads the page or most of its components. The installed tools can render a component to HTML but can't click it, so nothing covers the page's own upload handling.
- **The several-files list doesn't show custom fields.** Each row there is a file name, vendor and total. The answers are in the CSV. On the single-file page they appear when the reply finishes, not one by one like the standard fields.
