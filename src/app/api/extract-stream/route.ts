import { NextRequest } from "next/server";
import {
  getExtractionModel,
  type InvoiceExtraction,
  type SupportedImageMediaType,
} from "@/lib/claude";
import { extractInvoiceStream } from "@/lib/claude-stream";
import { mapPdfError, parsePdf, PdfParseError } from "@/lib/pdf";
import { looksLikePdf, maxUploadBytes } from "@/lib/limits";
import { confidenceSummary, deterministicFlags, mergeFlags } from "@/lib/validate";
import { toErrorResponse, type ExtractionErrorCode } from "@/lib/errors";
import { createLogger } from "@/lib/log";
import { clientIpFrom, extractLimit } from "@/lib/rate-limit";
import {
  consumeModelPricingMisconfig,
  consumeMonthlyBudgetMisconfig,
  exceedsMonthlyBudget,
  getModelPricing,
  getMonthlyCumulativeUsd,
} from "@/lib/cost";
import { CustomFieldsArraySchema, type CustomField } from "@/lib/custom-fields";

export const runtime = "nodejs";
export const maxDuration = 300;

const IMAGE_MIME_TYPES: Record<string, SupportedImageMediaType> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/png": "image/png",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

function detectImageMime(
  declaredMime: string,
  bytes: Buffer,
): SupportedImageMediaType | null {
  if (declaredMime in IMAGE_MIME_TYPES) return IMAGE_MIME_TYPES[declaredMime];
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png";
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  )
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  return null;
}

function sseEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function POST(request: NextRequest): Promise<Response> {
  const correlationId = crypto.randomUUID();
  const logger = createLogger(correlationId);
  const start = Date.now();
  const encoder = new TextEncoder();

  const respond = (
    code: ExtractionErrorCode,
    opts: {
      detected?: Record<string, unknown>;
      message?: string;
      retryAfterSeconds?: number;
    } = {},
  ) => {
    const { body, status, headers } = toErrorResponse({
      code,
      correlationId,
      detected: opts.detected,
      messageOverride: opts.message,
      retryAfterSeconds: opts.retryAfterSeconds,
    });
    logger.warn({
      route: "extract-stream",
      category: code,
      http_status: status,
      duration_ms: Date.now() - start,
      ...(code === "monthly-budget-exhausted"
        ? { monthly_cost_usd: getMonthlyCumulativeUsd() }
        : {}),
    });
    return Response.json(body, { status, headers });
  };

  // Pre-validation guards return non-streaming JSON errors so the client
  // can check response.ok before attempting to read the SSE stream body.
  const ip = clientIpFrom(request.headers);
  const limit = extractLimit(ip);
  if (!limit.ok) {
    return respond("rate-limited", {
      retryAfterSeconds: limit.retryAfterSeconds,
    });
  }

  const isMonthlyExhausted = exceedsMonthlyBudget();
  const monthlyMisconfig = consumeMonthlyBudgetMisconfig();
  if (monthlyMisconfig) {
    logger.warn({
      route: "extract-stream",
      category: "monthly-budget-misconfig",
      note: `MONTHLY_BUDGET_USD=${JSON.stringify(monthlyMisconfig.raw)} (${monthlyMisconfig.reason}); falling back to default`,
    });
  }
  if (isMonthlyExhausted) {
    return respond("monthly-budget-exhausted");
  }

  const configuredModel = getExtractionModel();
  const pricingMisconfig = consumeModelPricingMisconfig();
  if (pricingMisconfig) {
    const detailSuffix = pricingMisconfig.detail ? ` ${pricingMisconfig.detail}` : "";
    logger.warn({
      route: "extract-stream",
      category: "model-pricing-misconfig",
      note: `MODEL_PRICING_USD=${JSON.stringify(pricingMisconfig.raw)} (${pricingMisconfig.reason}); falling back to built-in pricing.${detailSuffix}`,
    });
  }
  if (getModelPricing(configuredModel) === null) {
    logger.error({
      route: "extract-stream",
      category: "model-API-failure",
      http_status: 502,
      duration_ms: Date.now() - start,
      note: `pricing not configured for model ${JSON.stringify(configuredModel)}`,
    });
    return respond("model-API-failure", {
      message: `Pricing is not configured for model "${configuredModel}". Set CLAUDE_MODEL to a supported model or extend MODEL_PRICING_USD.`,
    });
  }

  const formData = await request.formData().catch(() => null);
  if (!formData) {
    return respond("non-PDF", {
      message: "Invalid multipart/form-data body.",
    });
  }

  const file = formData.get("pdf");
  if (!(file instanceof File)) {
    return respond("non-PDF", {
      message: "Missing 'pdf' file field.",
    });
  }

  let customFields: CustomField[] = [];
  const customFieldsRaw = formData.get("custom_fields");
  if (typeof customFieldsRaw === "string" && customFieldsRaw.length > 0) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(customFieldsRaw);
    } catch {
      return respond("invalid-custom-fields", {
        message: "Malformed custom_fields field; expected JSON array.",
      });
    }
    const parseResult = CustomFieldsArraySchema.safeParse(parsedRaw);
    if (!parseResult.success) {
      return respond("invalid-custom-fields", {
        message: "Invalid custom_fields shape.",
      });
    }
    customFields = parseResult.data;
  }

  const declaredMime = (file.type || "").toLowerCase();
  const bytes = Buffer.from(await file.arrayBuffer());
  const imageMime = looksLikePdf(file) ? null : detectImageMime(declaredMime, bytes);

  if (!looksLikePdf(file) && !imageMime) {
    return respond("non-PDF", {
      detected: { mime: declaredMime || "unknown", size_bytes: file.size },
    });
  }

  const sizeCap = maxUploadBytes(file);
  if (file.size > sizeCap) {
    return respond("oversized-PDF", {
      detected: {
        size_bytes: file.size,
        mime: imageMime ?? declaredMime ?? "unknown",
        cap_bytes: sizeCap,
      },
    });
  }

  // All sync validation passed. Stream SSE events for the remainder.
  const visitorLeft = new AbortController();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (type: string, data: unknown) => {
        controller.enqueue(encoder.encode(sseEvent(type, data)));
      };
      const fail = (code: ExtractionErrorCode) => {
        logger.warn({
          route: "extract-stream",
          category: code,
          duration_ms: Date.now() - start,
        });
        send("error", { code, correlation_id: correlationId });
        controller.close();
      };

      send("progress", { phase: "parsing", message: "Reading file...", elapsed_ms: 0 });

      let pdfText: string | null = null;
      let pdfNumPages = 1;
      let pdfVisionFallback = false;

      if (!imageMime) {
        try {
          const pdfResult = await parsePdf(bytes);
          pdfText = pdfResult.text;
          pdfNumPages = pdfResult.num_pages;
        } catch (err) {
          if (err instanceof PdfParseError) {
            if (err.code === "image_only") {
              pdfVisionFallback = true;
              const detectedPages = err.detected?.num_pages;
              if (typeof detectedPages === "number") {
                pdfNumPages = detectedPages;
              }
            } else {
              fail(mapPdfError(err.code));
              return;
            }
          } else {
            fail("corrupt-PDF");
            return;
          }
        }
      }

      const visionUsed = imageMime !== null || pdfVisionFallback;
      const input =
        imageMime !== null
          ? { kind: "image" as const, data: bytes, mediaType: imageMime }
          : pdfVisionFallback
            ? { kind: "pdf" as const, data: bytes }
            : { kind: "text" as const, text: pdfText ?? "" };

      send("progress", {
        phase: "extracting",
        message: "Sending to Claude...",
        elapsed_ms: Date.now() - start,
      });

      for await (const event of extractInvoiceStream(input, {
        logger,
        customFields,
        signal: visitorLeft.signal,
      })) {
        if (event.type === "field") {
          send("field", { field: event.field, value: event.value });
        } else if (event.type === "progress") {
          send("progress", {
            phase: event.phase,
            message: event.message,
            elapsed_ms: event.elapsed_ms,
          });
        } else if (event.type === "error") {
          fail(event.code);
          return;
        } else if (event.type === "complete") {
          const modelFlags = (event.invoice as InvoiceExtraction).flags;
          const detFlags = deterministicFlags(event.invoice as InvoiceExtraction);
          const flags = mergeFlags(modelFlags, detFlags);
          const invoice: InvoiceExtraction = {
            ...(event.invoice as InvoiceExtraction),
            flags,
          };

          logger.info({
            route: "extract-stream",
            category: "ok",
            http_status: 200,
            pdf_size_bytes: bytes.length,
            pdf_num_pages: pdfNumPages,
            duration_ms: Date.now() - start,
            cost_usd: event.cost_usd ?? undefined,
            retry_count: event.retry_count,
          });

          send("complete", {
            correlation_id: correlationId,
            invoice,
            confidence_summary: confidenceSummary(invoice),
            pdf: { num_pages: pdfNumPages, size_bytes: bytes.length },
            input_type: imageMime ? "image" : "pdf",
            vision_used: visionUsed,
            usage: event.usage,
            duration_ms: {
              claude: event.duration_ms,
              total: Date.now() - start,
            },
            model: event.model,
            cost_usd: event.cost_usd,
            retry_count: event.retry_count,
          });
        }
      }

      if (!visitorLeft.signal.aborted) controller.close();
    },
    cancel() {
      visitorLeft.abort();
      logger.info({
        route: "extract-stream",
        category: "client-disconnected",
        duration_ms: Date.now() - start,
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Correlation-Id": correlationId,
    },
  });
}
