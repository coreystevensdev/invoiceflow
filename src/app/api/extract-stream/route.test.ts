import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PDFParse } from "pdf-parse";
import { POST } from "./route";
import {
  getMonthlyCumulativeUsd,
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
  vi.restoreAllMocks();
  delete process.env.CLAUDE_MODEL;
  delete process.env.MODEL_PRICING_USD;
  delete process.env.MONTHLY_BUDGET_USD;
  delete process.env.ANTHROPIC_API_KEY;
});

function buildRequest(formData: FormData): NextRequest {
  return new NextRequest("http://localhost/api/extract-stream", {
    method: "POST",
    body: formData,
  });
}

describe("POST /api/extract-stream pricing pre-check", () => {
  it("returns 502 model-API-failure when CLAUDE_MODEL has no resolved pricing", async () => {
    process.env.CLAUDE_MODEL = "totally-fake-model-2099";
    const response = await POST(buildRequest(new FormData()));
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.code).toBe("model-API-failure");
    expect(body.error).toMatch(/pricing is not configured/i);
    expect(body.error).toContain("totally-fake-model-2099");
  });

  it("returns 415 non-PDF when the pdf file field is missing", async () => {
    const response = await POST(buildRequest(new FormData()));
    expect(response.status).toBe(415);
    const body = await response.json();
    expect(body.code).toBe("non-PDF");
  });

  it("returns text/event-stream when a valid PDF is provided", async () => {
    const pdfMagicBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const file = new File([pdfMagicBytes], "test.pdf", { type: "application/pdf" });
    const formData = new FormData();
    formData.append("pdf", file);
    const response = await POST(buildRequest(formData));
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
  });
});

describe("POST /api/extract-stream custom fields", () => {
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

describe("POST /api/extract-stream file size", () => {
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

describe("POST /api/extract-stream when something goes wrong", () => {
  async function sampleUpload(): Promise<NextRequest> {
    const formData = new FormData();
    formData.append(
      "pdf",
      new File([await readFile("public/sample-invoice.pdf")], "sample.pdf", {
        type: "application/pdf",
      }),
    );
    return buildRequest(formData);
  }

  const logged = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map(([line]) => JSON.parse(String(line)));

  it("doesn't blame the file when the PDF reader won't load", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(PDFParse.prototype, "getText").mockRejectedValue(
      new Error("DOMMatrix is not defined"),
    );

    const body = await (await POST(await sampleUpload())).text();

    expect(body).toContain('"code":"pdf-reader-unavailable"');
    expect(logged(warn)).toEqual([
      expect.objectContaining({
        route: "extract-stream",
        category: "pdf-reader-unavailable",
      }),
    ]);
  });

  it("logs a failure that arrives after the stream has started", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "no" } },
        { status: 400 },
      ),
    );

    const response = await POST(await sampleUpload());

    expect(await response.text()).toContain('"code":"model-API-failure"');
    expect(logged(warn)).toEqual([
      expect.objectContaining({
        route: "extract-stream",
        category: "model-API-failure",
        correlation_id: response.headers.get("X-Correlation-Id"),
      }),
    ]);
  });

  it("logs a file it refuses before the stream starts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await POST(buildRequest(new FormData()));

    expect(logged(warn)).toEqual([
      expect.objectContaining({ category: "non-PDF", http_status: 415 }),
    ]);
  });

  it("stops the call to Anthropic and counts it when the person leaves", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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

    const response = await POST(await sampleUpload());
    await vi.waitFor(() => expect(upstream).toBeDefined());
    await response.body?.cancel();

    expect(upstream?.aborted).toBe(true);
    await vi.waitFor(() => expect(getMonthlyCumulativeUsd()).toBeGreaterThan(0));
    expect(logged(info).at(-1)).toMatchObject({ category: "client-disconnected" });
    expect(warn).not.toHaveBeenCalled();
  });
});
