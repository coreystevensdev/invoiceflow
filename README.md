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

InvoiceFlow extracts structured invoice data from PDFs and images using Claude and Zod. It returns vendor details, line items, tax, totals and due dates, with model-generated source evidence for review.

[Live demo](https://invoiceflow-cs.vercel.app)

## Features

- PDF text extraction and vision-based processing for scans and images.
- Streaming results, batch uploads and custom extraction fields on the one-shot extraction path.
- Editable results with source highlighting and keyboard-accessible evidence tooltips.
- JSON and CSV export, including invoice-level and line-item formats.
- Webhook forwarding with SSRF safeguards.
- In-memory document processing without application file storage.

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

    Browser->>Vercel Function: POST /api/extract (one-shot or batch)
    Vercel Function->>Vercel Function: rate-limit by IP
    Vercel Function->>Vercel Function: detect type from MIME + magic bytes
    Note over Vercel Function: Digital PDF -> pdf-parse -> text<br/>scanned PDF or image -> vision input
    Vercel Function->>Anthropic API: messages.parse(sys+user)
    Note over Anthropic API: Text, document or image content block<br/>prompt caching requested; effectiveness unmeasured<br/>Zod schema enforced at SDK boundary
    Anthropic API-->>Vercel Function: parsed_output, usage
    Vercel Function->>Vercel Function: deterministic flags + merge
    Vercel Function->>Vercel Function: post-call cost anomaly check
    Vercel Function->>Vercel Function: log usage by correlation id
    Vercel Function-->>Browser: JSON + correlation id
```

Digital PDFs use pdf-parse for text extraction. Scanned documents and images use Claude vision. Both document paths use the same base schema. The diagram shows the one-shot endpoint; the single-file UI uses `/api/extract-stream`, which streams provisional fields and validates the completed JSON with Zod. A deterministic validation pass checks extracted fields and merges its findings with model-generated flags.

## Technology stack

| Layer | Tools |
| --- | --- |
| Application | Next.js 16, TypeScript, React, Tailwind CSS 4 |
| AI | Anthropic SDK, Claude, Zod 4 |
| Documents | pdf-parse, pdfjs-dist |
| Testing | Vitest |
| Deployment | Vercel Fluid Compute |
| Cost control | TypeScript in-memory rolling-median and monthly cost checks |

## Security and reliability

- Nonce-based content security policy and security headers.
- Webhook URL validation, connection-time DNS checks and disabled redirect following.
- Typed errors with correlation IDs and retry guidance.
- Request limits, timeouts, bounded retries and cost controls.
- Structured logging that excludes document contents at current call sites.

See [engineering reference](docs/readme-engineering-reference.md) and [architecture decisions](docs/adr/) for implementation details.

## Routes

| Route | Method | What it does |
|---|---|---|
| `/` | GET | Landing + extraction UI |
| `/api/extract-stream` | POST (multipart) | What the single-file upload on the live page actually calls. Same `pdf` form field, streamed back as SSE so field values appear as they are extracted |
| `/api/extract` | POST (multipart) | `pdf` form field (PDF or image: JPG, PNG, GIF, WebP) returns an `ExtractResponse` JSON in one response. Used for batch and by any API client |
| `/api/csv` | POST (JSON) | `{invoices, format: "summary" \| "line_items"}` returns a CSV download |
| `/api/webhook` | POST (JSON) | `{webhook_url, invoice, verbose?}` POSTs to your URL |
| `/robots.txt`, `/sitemap.xml`, `/schema.jsonld` | GET | SEO surfaces |

The extraction, CSV and webhook handlers use an `X-Correlation-Id` response header (UUID v4) for log lookups; JSON responses also carry a `correlation_id` where applicable. Errors are typed; the discriminated union lives in `src/lib/errors.ts`.

## Getting Started

```bash
cp .env.example .env.local
# paste your Anthropic API key into .env.local
npm install
npm run dev
```

Open http://localhost:3000 and drop a PDF.

## Testing and extraction accuracy

The repository reports 179 automated tests. Measured coverage on December 1, 2026 was 66.66% line and 48.68% branch coverage, enforced through a CI ratchet. The upload flow does not yet have end-to-end tests.

| Evaluation metric | Reported result |
| --- | --- |
| Invoice pass rate | 100.0% (150/150) |
| Field accuracy | 100.0% (1350/1350) |

The committed November 22, 2026 run used `claude-sonnet-4-6` and corpus fingerprint `2d964d0d2d0d`. It scores nine fields against ground truth, not line-item accuracy or source-evidence correctness. The scorer permits unspecified expected values and uses normalization and numeric tolerance. Each invoice is sampled once; these results are not a guaranteed accuracy rate.

A repeated experiment on one ambiguous invoice found that generating reasoning before the extracted value improved correct responses from 4/10 to 10/10 (Fisher p = 0.0108). This result applies to the tested fixture and model.

Run `npm run eval:generate`, `npm run eval`, and `npm run eval:report` with a live API key to regenerate fixtures and run a new paid evaluation. The full evaluation runs separately from per-commit CI.

See [accuracy results](eval-results/accuracy-table.md) and [failure details](eval-results/failures.md).

AI-assisted development was used. Schema validation, automated tests and fixture-based evaluation help verify the implementation.

## Known limitations

- No persistent invoice history or resume-on-failure.
- Rate limits and cost history are per instance, not globally shared.
- Scanned documents depend on Claude vision and cost more to process.
- Model pricing uses a built-in map or `MODEL_PRICING_USD` overrides; unpriced models are rejected before calling Claude.
- Streaming validates the base schema; custom fields are only retained in the one-shot path. Cost anomaly checks occur after API usage is incurred.
- CSV exports use a generic schema; third-party accounting imports have not been tested.
- The corpus fingerprint does not guarantee every fixture was executed.
- Prompt caching effectiveness has not been measured.

See [full engineering reference](docs/readme-engineering-reference.md#known-limitations) for additional caveats and measurements.

## Deploy

```bash
npx vercel          # preview
npx vercel --prod   # production
```

Required env: `ANTHROPIC_API_KEY`. Optional: `CLAUDE_MODEL` (default `claude-sonnet-4-6`), `MODEL_PRICING_USD`, `SITE_URL`, `MONTHLY_BUDGET_USD` (default 25 per instance). See `.env.example`. The 25 MB PDF size cap and 3.5 MB image cap are `MAX_PDF_BYTES` and `MAX_IMAGE_BYTES` in `src/lib/limits.ts`.

## Related project

[**Tellsight**](https://github.com/coreystevensdev/tellsight) applies the same Claude + privacy-first approach to interpreting business data rather than extracting it. The two compose: InvoiceFlow turns PDF invoices into CSVs; Tellsight reads CSVs and explains what's in them.

## License

[MIT](LICENSE)
