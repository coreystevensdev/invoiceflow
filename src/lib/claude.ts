import { setTimeout as sleep } from "node:timers/promises";
import Anthropic, { APIConnectionError, APIError } from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { ExtractionError, type ExtractionErrorCode } from "./errors";
import {
  computeCost,
  exceedsBudget,
  recordCost,
  recordMonthlyCost,
  recordUnreportedCost,
} from "./cost";
import type { Logger } from "./log";
import type { CustomField } from "./custom-fields";

const ConfidenceEnum = z.enum(["high", "medium", "low"]);

// Key order is generation order in structured output, so reasoning comes first.
// With value first the model emitted a number and then wrote a justification for
// it, which is rationalisation rather than reasoning: on the one fixture whose
// printed subtotal disagrees with its line items, a sample returned 593.60 while
// its own reasoning text concluded "Printed subtotal is 641.60". The value was
// already written by the time the reasoning reached the right answer.
const FieldWithReasoning = <T extends z.ZodTypeAny>(valueSchema: T) =>
  z.object({
    reasoning: z.string(),
    confidence: ConfidenceEnum,
    value: valueSchema.nullable(),
  });

const VendorField = z.object({
  name: z.string().nullable(),
  address: z.string().nullable(),
  confidence: ConfidenceEnum,
  reasoning: z.string(),
});

const LineItem = z.object({
  description: z.string().nullable(),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable(),
  amount: z.number().nullable(),
  reasoning: z.string().optional(),
});

// Same ordering rule as FieldWithReasoning: describe the finding, then classify
// it. With severity first the model chose "error" and then wrote a message
// stating the condition was satisfied, e.g. an error flag reading "Subtotal +
// Tax does not equal Total: 641.60 + 41.70 = 683.30, which matches the printed
// Total of 683.30".
const Flag = z.object({
  message: z.string(),
  severity: z.enum(["info", "warning", "error"]),
});

export const InvoiceExtractionSchema = z.object({
  invoice_number: FieldWithReasoning(z.string()),
  vendor: VendorField,
  bill_date: FieldWithReasoning(z.string()),
  due_date: FieldWithReasoning(z.string()),
  po_number: FieldWithReasoning(z.string()),
  subtotal: FieldWithReasoning(z.number()),
  tax: FieldWithReasoning(z.number()),
  total: FieldWithReasoning(z.number()),
  currency: FieldWithReasoning(z.string()),
  line_items: z.array(LineItem),
  flags: z.array(Flag),
});

export type ExtractionConfidence = z.infer<typeof ConfidenceEnum>;
export type ExtractionFlag = z.infer<typeof Flag>;

// Text or a number, whatever type the user picked. The streaming path only asks
// for a type, and an "Account number" set to number can still print as AC-4451.
const CustomFieldAnswer = FieldWithReasoning(z.union([z.string(), z.number()]));

/** An extraction with any custom fields, keyed by id. The export routes take this back from the page. */
export const InvoiceWithCustomFieldsSchema = InvoiceExtractionSchema.extend({
  custom_fields: z
    .record(z.string(), CustomFieldAnswer.extend({ name: z.string().optional() }))
    .optional(),
});

export type InvoiceExtraction = z.infer<typeof InvoiceWithCustomFieldsSchema>;

/**
 * Build a Zod schema for the response when custom fields are in play.
 * Falls through to the base schema when there are none, so the cache_key
 * (which depends on the JSON Schema sent to Anthropic) stays stable for
 * the common no-custom-fields case.
 */
export function buildExtractionSchema(customFields: CustomField[]) {
  if (customFields.length === 0) {
    return InvoiceExtractionSchema;
  }
  const customShape: Record<string, z.ZodTypeAny> = {};
  for (const f of customFields) {
    const valueSchema = f.type === "number" ? z.number() : z.string();
    customShape[f.id] = FieldWithReasoning(valueSchema);
  }
  return InvoiceExtractionSchema.extend({
    custom_fields: z.object(customShape),
  });
}

/**
 * Adds the custom fields that were asked for, with the names the user gave them.
 * Anything else in the reply stays out: text on an invoice can talk the model
 * into extra fields, and the CSV and the webhook would pass them on.
 */
export function withCustomFields(
  invoice: InvoiceExtraction,
  reply: unknown,
  customFields: CustomField[],
): InvoiceExtraction {
  if (customFields.length === 0) return invoice;
  const answers =
    (reply as { custom_fields?: Record<string, unknown> }).custom_fields ?? {};
  return {
    ...invoice,
    custom_fields: Object.fromEntries(
      customFields.map((f) => {
        const answer = CustomFieldAnswer.safeParse(answers[f.id]);
        const field = answer.success
          ? answer.data
          : {
              value: null,
              confidence: "low" as const,
              reasoning: "Claude's reply had no usable answer for this field.",
            };
        return [f.id, { ...field, name: f.name.trim() || f.id }];
      }),
    ),
  };
}

export const EXTRACTION_SYSTEM_PROMPT = `You are an expert accounts payable clerk with 15 years of experience reading invoices across industries and languages. Your job is to extract structured data from raw invoice text with maximum accuracy and transparency.

CRITICAL RULES:
1. Return ONLY valid JSON matching the provided schema. No preamble, no markdown, no explanation outside the JSON.
2. For every extracted field, include a "reasoning" string citing the specific text from the document that supports the value (e.g., "Extracted '$1,247.89' from line 'Total: $1,247.89' on page 1, following 'Subtotal' and 'Tax' rows").
3. If a field cannot be extracted confidently, set its value to null and explain in "reasoning" why (e.g., "No due date found; document shows only 'Net 30' terms without a bill date").
4. Confidence levels:
   - "high": Value is explicitly labeled in the document (e.g., "Total: $1,247.89").
   - "medium": Value is inferred from context but clear (e.g., last number in the totals section).
   - "low": Value is ambiguous or reconstructed (e.g., OCR-garbled digit).
5. All dates must be ISO 8601 (YYYY-MM-DD). Convert from any source format.
6. All monetary values must be numeric (no currency symbols). Use the "currency" field to specify ISO 4217 (USD, EUR, JPY, etc.).
7. Never guess. Null with reasoning beats a hallucinated value.
8. The user message includes a <today> tag with today's date in ISO format (YYYY-MM-DD). Use that as the reference for any "past" or "future" date reasoning. Do not rely on training-time knowledge of the current date.
9. Report the figure the document prints, never one you calculate. When a printed subtotal or total disagrees with the amounts above it, extract the printed value unchanged and do not correct it. The arithmetic flag for that is the code's, not yours; see FLAGS below.

FLAGS. Do not check arithmetic or date consistency. deterministicFlags() in
src/lib/validate.ts already computes subtotal + tax against total, line items
against subtotal, due date against bill date, a future bill date, a non-positive
total, and a missing vendor name, and its verdict is the one shown to the user.
Repeating those produced two flags for one finding in different words, and on an
invoice whose printed arithmetic was correct it produced a fabricated error:
"Subtotal + Tax does not equal Total: 641.60 + 41.70 = 683.30, which matches the
printed Total of 683.30". The code had correctly declined to flag it.

Use the "flags" array only for what cannot be computed from the extracted values:
- A figure is printed but illegible or ambiguous, so the value is a best reading → severity: warning
- The document states something that contradicts a field you extracted → severity: warning
- Currency could not be determined → severity: info

Leave the array empty when there is nothing of that kind to report.

Return the JSON object only.`;

export const DEFAULT_EXTRACTION_MODEL = "claude-sonnet-4-6";
export const EXTRACTION_MAX_TOKENS = 4096;
export const EXTRACTION_TIMEOUT_MS = 90_000;
export const EXTRACTION_MAX_RETRIES = 2;

export function getExtractionModel(): string {
  const fromEnv = process.env.CLAUDE_MODEL;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return DEFAULT_EXTRACTION_MODEL;
}

export interface UsageSummary {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
}

export interface ExtractionResult {
  invoice: InvoiceExtraction;
  usage: UsageSummary;
  duration_ms: number;
  model: string;
  cost_usd: number | null;
  retry_count: number;
}

export interface ExtractInvoiceOptions {
  apiKey?: string;
  model?: string;
  logger?: Logger;
  signal?: AbortSignal;
  /**
   * User-defined custom fields. When non-empty, the response schema is
   * extended with a `custom_fields` object and the prompt instructs Claude
   * to populate it. Defaults to no custom fields.
   */
  customFields?: CustomField[];
}

/**
 * An exhausted Anthropic balance arrives as a 400. A miss falls through to
 * model-API-failure, which is where every one of these used to land: a 502
 * telling the uploader Anthropic was broken when the real answer was that this
 * deployment had run out of money.
 *
 * Two signals, because neither is sufficient alone. `type` is the structured
 * one and the SDK says to prefer it: the docstring on `apiMessage` reads "its
 * wording can change, so don't match on it." But there is no `error_code` for
 * an empty balance, and `BillingErrorObject` carries only `message` and `type`,
 * so `type` is as structured as this case gets, and whether Anthropic sends
 * `billing_error` rather than `invalid_request_error` for it is not something
 * this repo can verify without draining the balance to find out. The sentence
 * match stays as the path that is known to work.
 *
 * Deliberately still gated on 400. A `billing_error` at another status is a
 * billing problem of some other kind, and this maps to copy that says the
 * balance is empty.
 */
export function isCreditExhausted(err: unknown): boolean {
  if (!(err instanceof APIError) || err.status !== 400) return false;
  return (
    err.type === "billing_error" ||
    /credit balance is too low/i.test(err.message ?? "")
  );
}

/**
 * What the SDK would retry by itself. That's switched off, because its three
 * tries ran inside each of ours.
 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof APIConnectionError) return true;
  if (err instanceof APIError) {
    const status = err.status ?? 0;
    return [408, 409, 429].includes(status) || status >= 500;
  }
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return /network|timeout|ECONN|fetch failed/i.test(err.message);
  }
  return false;
}

export async function waitToRetry(
  err: unknown,
  attempt: number,
  signal: AbortSignal,
): Promise<void> {
  const askedFor =
    err instanceof APIError ? Number(err.headers?.get("retry-after")) * 1000 : 0;
  const ms = askedFor > 0 ? askedFor : 400 * Math.pow(2, attempt);
  // An abort ends the wait, and the next try then fails for the same reason.
  await sleep(ms, undefined, { signal }).catch(() => {});
}

export type SupportedImageMediaType =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp";

export type ExtractionInput =
  | { kind: "text"; text: string }
  | { kind: "image"; data: Buffer; mediaType: SupportedImageMediaType }
  | { kind: "pdf"; data: Buffer };

// Uses UUIDs as JSON keys so user-supplied names never become schema keys.
function buildCustomFieldsBlock(customFields: CustomField[] = []): string {
  if (customFields.length === 0) return "";
  const lines = customFields
    .map(
      (f) =>
        `- ID "${f.id}" (${f.type}, displayed as "${f.name.trim()}"): ${f.description.trim()}`,
    )
    .join("\n");
  return `\n\nAdditionally, extract these user-defined custom fields. Place them under "custom_fields" in the response, keyed exactly by the IDs below. Each value uses the same {value, confidence, reasoning} shape as the standard fields:\n${lines}`;
}

export function buildUserContent(
  input: ExtractionInput,
  today: string,
  customFields: CustomField[] = [],
) {
  const customBlock = buildCustomFieldsBlock(customFields);
  if (input.kind === "text") {
    return `<today>${today}</today>\n<invoice_text>\n${input.text}\n</invoice_text>\n\nExtract the invoice data per the schema.${customBlock}`;
  }
  if (input.kind === "image") {
    return [
      {
        type: "image" as const,
        source: {
          type: "base64" as const,
          media_type: input.mediaType,
          data: input.data.toString("base64"),
        },
      },
      {
        type: "text" as const,
        text: `<today>${today}</today>\n\nThe image above is an invoice. Extract the invoice data per the schema. For every reasoning string, prefix it with "[bbox: x, y, w, h] " where x, y, w, h are normalized 0..1 coordinates of the region in the image (e.g., "[bbox: 0.7, 0.05, 0.25, 0.06] Invoice number labeled at top-right..."). If you can't localize visually, prefix with "[bbox: none] ".${customBlock}`,
      },
    ];
  }
  // input.kind === "pdf": scanned/image-only PDF routed through vision.
  return [
    {
      type: "document" as const,
      source: {
        type: "base64" as const,
        media_type: "application/pdf" as const,
        data: input.data.toString("base64"),
      },
    },
    {
      type: "text" as const,
      text: `<today>${today}</today>\n\nThe document above is a scanned (image-only) invoice PDF. Extract the invoice data per the schema. For every reasoning string, prefix it with "[bbox: x, y, w, h] " where x, y, w, h are normalized 0..1 coordinates of the region on the FIRST page of the document (the rendered preview shows page 1 only). If the value doesn't appear on page 1, or you can't localize visually, prefix with "[bbox: none] ".${customBlock}`,
    },
  ];
}

export async function extractInvoice(
  input: ExtractionInput,
  options: ExtractInvoiceOptions = {},
): Promise<ExtractionResult> {
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new ExtractionError(
      "model-API-failure",
      "ANTHROPIC_API_KEY is not set. Copy .env.example to .env.local and add your key.",
    );
  }

  const model = options.model ?? getExtractionModel();
  const logger = options.logger;
  const client = new Anthropic({ apiKey, maxRetries: 0 });
  const timeoutSignal = AbortSignal.timeout(EXTRACTION_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const start = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const customFields = options.customFields ?? [];
  const format = zodOutputFormat(buildExtractionSchema(customFields));
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= EXTRACTION_MAX_RETRIES; attempt++) {
    try {
      // create, not parse: parse throws on a cut-off reply before its usage can be read.
      const response = await client.messages.create(
        {
          model,
          max_tokens: EXTRACTION_MAX_TOKENS,
          system: [
            {
              type: "text",
              text: EXTRACTION_SYSTEM_PROMPT,
              cache_control: { type: "ephemeral" },
            },
          ],
          messages: [
            {
              role: "user",
              content: buildUserContent(input, today, customFields),
            },
          ],
          output_config: { format },
        },
        { signal },
      );

      const duration_ms = Date.now() - start;
      const usage: UsageSummary = {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_creation_input_tokens:
          response.usage.cache_creation_input_tokens ?? null,
        cache_read_input_tokens:
          response.usage.cache_read_input_tokens ?? null,
      };

      const cost_usd = computeCost(usage, model);
      if (cost_usd !== null) {
        // Anthropic bills tokens regardless of which path we throw on,
        // so the monthly aggregate must include over-cap requests too.
        // Otherwise an attacker spamming just-over-cap requests burns
        // the budget invisibly to the monthly tracker.
        recordMonthlyCost(cost_usd);
        const budget = exceedsBudget(cost_usd);
        if (budget.exceeded) {
          logger?.warn({
            category: "cost-budget-exceeded",
            cost_usd,
            budget_cap_usd: budget.cap ?? undefined,
            retry_count: attempt,
          });
          throw new ExtractionError(
            "cost-budget-exceeded",
            `Cost ${cost_usd.toFixed(4)} exceeded cap ${budget.cap?.toFixed(4) ?? "unknown"}.`,
            { observed_usd: cost_usd, cap_usd: budget.cap ?? null },
          );
        }
        recordCost(cost_usd);
      }

      if (response.stop_reason === "max_tokens") {
        throw new ExtractionError(
          "invoice-too-long",
          `The reply was cut off at ${EXTRACTION_MAX_TOKENS} tokens.`,
        );
      }

      const text = response.content.find((block) => block.type === "text");
      if (!text) {
        throw new ExtractionError(
          "model-API-failure",
          "Claude returned an unparseable response.",
        );
      }
      const invoice = format.parse(text.text);

      return {
        invoice: withCustomFields(invoice, invoice, customFields),
        usage,
        duration_ms,
        model,
        cost_usd,
        retry_count: attempt,
      };
    } catch (err) {
      lastError = err;
      if (err instanceof ExtractionError) throw err;

      // Out of time, or the person left. Anthropic may still bill for it.
      if (signal.aborted) recordUnreportedCost(model, EXTRACTION_MAX_TOKENS);

      // The SDK throws its own error type for an abort, so don't go by the name.
      if (timeoutSignal.aborted) {
        throw new ExtractionError(
          "extraction-timeout",
          `Extraction exceeded ${EXTRACTION_TIMEOUT_MS} ms.`,
          { duration_ms: Date.now() - start },
        );
      }

      if (attempt < EXTRACTION_MAX_RETRIES && isRetryable(err)) {
        // Include the error class and (if APIError) the HTTP status so
        // log triage can distinguish rate-limit pressure from upstream 5xx
        // from network blips. The retry policy treats them all the same,
        // but operator response differs.
        const errorTag =
          err instanceof APIError
            ? `APIError${err.status ? ` ${err.status}` : ""}`
            : err instanceof Error
              ? err.name
              : "unknown";
        logger?.warn({
          category: "model-API-failure",
          retry_count: attempt,
          note: `transient (${errorTag}), retrying`,
          duration_ms: Date.now() - start,
        });
        await waitToRetry(err, attempt, signal);
        continue;
      }

      break;
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : "Unknown extraction failure.";
  const code: ExtractionErrorCode = isCreditExhausted(lastError)
    ? "model-credits-exhausted"
    : "model-API-failure";
  throw new ExtractionError(code, message, {
    duration_ms: Date.now() - start,
  });
}
