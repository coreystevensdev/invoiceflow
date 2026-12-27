import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  InvoiceWithCustomFieldsSchema,
  type InvoiceExtraction,
} from "@/lib/claude";
import { confidenceSummary } from "@/lib/validate";
import { toErrorResponse } from "@/lib/errors";
import { createLogger } from "@/lib/log";
import { clientIpFrom, inquiryLimit } from "@/lib/rate-limit";
import { assertPublicHttpUrl, webhookFetch } from "@/lib/ssrf-guard";

export const runtime = "nodejs";
export const maxDuration = 60;

const RequestSchema = z.object({
  webhook_url: z.string().url(),
  invoice: InvoiceWithCustomFieldsSchema,
  verbose: z.boolean().default(false),
  idempotency_key: z.string().min(1).max(255).optional(),
});

function stripReasoning(invoice: InvoiceExtraction) {
  const drop = <T extends { reasoning?: unknown }>(
    obj: T,
  ): Omit<T, "reasoning"> => {
    const copy = { ...obj };
    delete (copy as { reasoning?: unknown }).reasoning;
    return copy;
  };

  return {
    invoice_number: drop(invoice.invoice_number),
    vendor: drop(invoice.vendor),
    bill_date: drop(invoice.bill_date),
    due_date: drop(invoice.due_date),
    po_number: drop(invoice.po_number),
    subtotal: drop(invoice.subtotal),
    tax: drop(invoice.tax),
    total: drop(invoice.total),
    currency: drop(invoice.currency),
    line_items: invoice.line_items.map((li) => drop(li)),
    flags: invoice.flags,
    ...(invoice.custom_fields && {
      custom_fields: Object.fromEntries(
        Object.entries(invoice.custom_fields).map(([id, f]) => [id, drop(f)]),
      ),
    }),
  };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const correlationId = crypto.randomUUID();
  const logger = createLogger(correlationId);
  const start = Date.now();

  const ip = clientIpFrom(request.headers);
  const limit = inquiryLimit(ip);
  if (!limit.ok) {
    const { body, status, headers } = toErrorResponse({
      code: "rate-limited",
      correlationId,
      retryAfterSeconds: limit.retryAfterSeconds,
    });
    logger.warn({
      route: "webhook",
      category: "rate-limited",
      http_status: status,
      rate_limit_remaining: 0,
      duration_ms: Date.now() - start,
    });
    return NextResponse.json(body, { status, headers });
  }

  const bodyJson = await request.json().catch(() => null);
  const parsed = RequestSchema.safeParse(bodyJson);
  if (!parsed.success) {
    logger.warn({
      route: "webhook",
      category: "invalid-request",
      http_status: 400,
      duration_ms: Date.now() - start,
    });
    return NextResponse.json(
      {
        error: "Invalid request body.",
        code: "invalid-request",
        correlation_id: correlationId,
        details: parsed.error.format(),
      },
      {
        status: 400,
        headers: { "X-Correlation-Id": correlationId },
      },
    );
  }

  const { webhook_url, invoice, verbose, idempotency_key } = parsed.data;

  try {
    await assertPublicHttpUrl(webhook_url);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({
      route: "webhook",
      category: "webhook-url-blocked",
      http_status: 400,
      duration_ms: Date.now() - start,
    });
    return NextResponse.json(
      {
        error: message,
        code: "webhook-url-blocked",
        correlation_id: correlationId,
      },
      {
        status: 400,
        headers: { "X-Correlation-Id": correlationId },
      },
    );
  }

  const payload = {
    event: "invoice.extracted",
    timestamp: new Date().toISOString(),
    correlation_id: correlationId,
    idempotency_key: idempotency_key ?? null,
    invoice: verbose ? invoice : stripReasoning(invoice),
    confidence_summary: confidenceSummary(invoice),
  };

  const outboundHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Correlation-Id": correlationId,
  };
  if (idempotency_key) {
    outboundHeaders["Idempotency-Key"] = idempotency_key;
  }

  let status: number;
  let responseText: string;
  const fetchStart = Date.now();
  try {
    // Deliberate data-egress point: this forwards the extracted invoice to
    // whatever URL the caller supplies. That's the feature (send my
    // extraction results to my own endpoint), but it means the app's
    // zero-retention claim only covers the request lifecycle up to this
    // call. Once a webhook is configured, invoice content leaves this
    // process and this app has no control over what the destination does
    // with it.
    const res = await webhookFetch(webhook_url, {
      method: "POST",
      headers: outboundHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
    status = res.status;
    responseText = await res.text().catch(() => "");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({
      route: "webhook",
      category: "webhook-failed",
      http_status: 502,
      duration_ms: Date.now() - fetchStart,
      note: "outbound fetch failed",
    });
    return NextResponse.json(
      {
        error: `Webhook request failed: ${message}`,
        code: "webhook-failed",
        correlation_id: correlationId,
        duration_ms: Date.now() - fetchStart,
      },
      {
        status: 502,
        headers: { "X-Correlation-Id": correlationId },
      },
    );
  }

  logger.info({
    route: "webhook",
    category: "ok",
    http_status: 200,
    duration_ms: Date.now() - fetchStart,
    rate_limit_remaining: limit.remaining,
  });

  return NextResponse.json(
    {
      correlation_id: correlationId,
      webhook_url,
      status,
      response_preview: responseText.slice(0, 500),
      duration_ms: Date.now() - fetchStart,
    },
    {
      headers: { "X-Correlation-Id": correlationId },
    },
  );
}
