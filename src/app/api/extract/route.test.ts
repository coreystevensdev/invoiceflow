import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import {
  getMonthlyCumulativeUsd,
  recordCost,
  resetHistoryForTests,
  resetMonthlyStateForTests,
} from "@/lib/cost";
import { resetForTests as resetRateLimit } from "@/lib/rate-limit";

beforeEach(() => {
  resetHistoryForTests();
  resetMonthlyStateForTests();
  resetRateLimit();
  delete process.env.CLAUDE_MODEL;
  delete process.env.MODEL_PRICING_USD;
  delete process.env.MONTHLY_BUDGET_USD;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key-not-real";
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CLAUDE_MODEL;
  delete process.env.MODEL_PRICING_USD;
  delete process.env.MONTHLY_BUDGET_USD;
  delete process.env.ANTHROPIC_API_KEY;
});

function buildRequest(formData: FormData, signal?: AbortSignal): NextRequest {
  return new NextRequest("http://localhost/api/extract", {
    method: "POST",
    body: formData,
    signal,
  });
}

describe("POST /api/extract pricing pre-check", () => {
  it("returns 502 model-API-failure when CLAUDE_MODEL has no resolved pricing", async () => {
    process.env.CLAUDE_MODEL = "totally-fake-model-2099";
    const response = await POST(buildRequest(new FormData()));
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.code).toBe("model-API-failure");
    expect(body.error).toMatch(/pricing is not configured/i);
    expect(body.error).toContain("totally-fake-model-2099");
    expect(typeof body.correlation_id).toBe("string");
    expect(response.headers.get("X-Correlation-Id")).toBe(body.correlation_id);
  });

  it("accepts a CLAUDE_MODEL that resolves via MODEL_PRICING_USD override", async () => {
    process.env.CLAUDE_MODEL = "claude-sonnet-5-0";
    process.env.MODEL_PRICING_USD = JSON.stringify({
      "claude-sonnet-5-0": { inputPerMillion: 4, outputPerMillion: 20 },
    });
    // Empty form-data fails the next gate (non-PDF) rather than the
    // pricing pre-check. That gate is the contract we want to confirm:
    // pricing pre-check did not block, and the request advanced.
    const response = await POST(buildRequest(new FormData()));
    expect(response.status).toBe(415);
    const body = await response.json();
    expect(body.code).toBe("non-PDF");
  });

  it("falls back to built-in pricing when MODEL_PRICING_USD is malformed JSON", async () => {
    process.env.CLAUDE_MODEL = "claude-sonnet-4-6";
    process.env.MODEL_PRICING_USD = "not json {";
    const response = await POST(buildRequest(new FormData()));
    // Built-in pricing covers claude-sonnet-4-6, so the pre-check passes
    // and the request advances to the next gate (non-PDF on empty form).
    expect(response.status).toBe(415);
    const body = await response.json();
    expect(body.code).toBe("non-PDF");
  });
});

describe("POST /api/extract file size", () => {
  it("returns 413 oversized-PDF for a PDF over 4 MB", async () => {
    const formData = new FormData();
    formData.append(
      "pdf",
      new File([new Uint8Array(4 * 1024 * 1024 + 1)], "big.pdf", {
        type: "application/pdf",
      }),
    );
    const response = await POST(buildRequest(formData));
    expect(response.status).toBe(413);
    expect((await response.json()).code).toBe("oversized-PDF");
  });
});

describe("POST /api/extract custom fields", () => {
  it.each([
    ["isn't JSON", "account number"],
    [
      "has a field with no name",
      JSON.stringify([{ id: "a", name: "", type: "string", description: "Account number" }]),
    ],
  ])("blames the list and not the file when it %s", async (_why, list) => {
    const formData = new FormData();
    formData.append("pdf", new File(["%PDF-"], "invoice.pdf", { type: "application/pdf" }));
    formData.append("custom_fields", list);

    const response = await POST(buildRequest(formData));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid-custom-fields" });
  });
});

describe("POST /api/extract when the person leaves", () => {
  it("stops the call to Anthropic and still counts it toward the month", async () => {
    recordCost(0.02);
    const visitor = new AbortController();
    let upstream: AbortSignal | null | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((_url, init) => {
        upstream = init?.signal;
        return new Promise((_resolve, reject) => {
          upstream?.addEventListener("abort", () => reject(upstream?.reason));
        });
      }),
    );
    const formData = new FormData();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    formData.append("pdf", new File([png], "invoice.png", { type: "image/png" }));

    const response = POST(buildRequest(formData, visitor.signal));
    await vi.waitFor(() => expect(upstream).toBeDefined());
    visitor.abort();
    await vi.waitFor(() => expect(upstream?.aborted).toBe(true));

    expect((await response).status).toBe(499);
    // A usual call, plus the longest reply it was allowed: 4,096 tokens at $15 a million.
    expect(getMonthlyCumulativeUsd()).toBeCloseTo(0.02 + 0.06144, 8);
  });
});
