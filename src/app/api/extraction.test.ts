import { readFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import { PDFParse } from "pdf-parse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getMonthlyCumulativeUsd,
  recordCost,
  resetHistoryForTests,
  resetMonthlyStateForTests,
} from "@/lib/cost";
import { resetForTests as resetRateLimit } from "@/lib/rate-limit";
import { readExtractionEvents } from "@/lib/sse";
import { POST as extract } from "./extract/route";
import { POST as extractStream } from "./extract-stream/route";

const read = <T>(value: T) => ({ reasoning: "", confidence: "high", value });

const yenInvoice = {
  invoice_number: read("INV-7"),
  vendor: { name: "Acme", address: null, confidence: "high", reasoning: "" },
  bill_date: read("2026-04-01"),
  due_date: read("2026-04-30"),
  po_number: read(null),
  subtotal: read(1234),
  tax: read(123),
  total: read(1358),
  currency: read("JPY"),
  line_items: [],
  flags: [],
};

let usage = { input_tokens: 1000, output_tokens: 1000 };
const claude = vi.fn<typeof fetch>(async (_url, init) => {
  const text = JSON.stringify(yenInvoice);
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    stop_reason: "end_turn",
    stop_sequence: null,
    usage,
  };
  if (!JSON.parse(String(init?.body)).stream) {
    return Response.json({ ...message, content: [{ type: "text", text }] });
  }
  const events = [
    { type: "message_start", message: { ...message, content: [] } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
});

/** What the request to Claude carried, minus the instructions around it. */
function sentToClaude() {
  const { content } = JSON.parse(String(claude.mock.calls[0][1]?.body)).messages[0];
  return typeof content === "string" ? content : content[0].type;
}

const SCAN = Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF`);

beforeEach(() => {
  resetHistoryForTests();
  resetMonthlyStateForTests();
  resetRateLimit();
  usage = { input_tokens: 1000, output_tokens: 1000 };
  claude.mockClear();
  vi.stubGlobal("fetch", claude);
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-key-not-real");
  vi.stubEnv("CLAUDE_MODEL", "claude-sonnet-4-6");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  [
    "a batch",
    extract,
    (response: Response) => response.json(),
  ],
  [
    "one file",
    extractStream,
    async ({ body }: Response) => {
      let last: Record<string, unknown> = {};
      for await (const { data } of readExtractionEvents(body!)) last = data;
      return last;
    },
  ],
])("uploading %s", (_name, post, answer) => {
  async function upload(bytes: Uint8Array<ArrayBuffer>, name: string, type: string) {
    const body = new FormData();
    body.append("pdf", new File([bytes], name, { type }));
    return answer(await post(new NextRequest("http://localhost/", { method: "POST", body })));
  }
  const uploadSample = async () =>
    upload(
      new Uint8Array(await readFile("public/sample-invoice.pdf")),
      "sample.pdf",
      "application/pdf",
    );

  it("sends the words of a digital PDF and returns the invoice", async () => {
    const result = await uploadSample();

    expect(sentToClaude()).toContain("INV-2026-0042");
    expect(result).toMatchObject({
      input_type: "pdf",
      vision_used: false,
      invoice: { invoice_number: { value: "INV-7" }, flags: [] },
      confidence_summary: { high: 8, empty: 1 },
    });
    expect(getMonthlyCumulativeUsd()).toBeCloseTo(0.018, 8);
  });

  it("sends a scan as the file itself", async () => {
    const result = await upload(new Uint8Array(SCAN), "scan.pdf", "application/pdf");

    expect(sentToClaude()).toBe("document");
    expect(result).toMatchObject({ input_type: "pdf", vision_used: true });
  });

  it("recognizes a photo that arrives without its type", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const result = await upload(jpeg, "photo", "application/octet-stream");

    expect(sentToClaude()).toBe("image");
    expect(result).toMatchObject({ input_type: "image", vision_used: true });
  });

  it("answers a body it can't read instead of crashing", async () => {
    const request = new NextRequest("http://localhost/", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: "not a form",
    });

    expect((await post(request)).status).toBe(415);
  });

  it("doesn't blame the file when the PDF reader won't load", async () => {
    vi.spyOn(PDFParse.prototype, "getText").mockRejectedValue(
      new Error("DOMMatrix is not defined"),
    );

    expect(await uploadSample()).toMatchObject({ code: "pdf-reader-unavailable" });
    expect(claude).not.toHaveBeenCalled();
  });

  it("refuses a reply that costs over three times the usual, and still counts it", async () => {
    for (let i = 0; i < 5; i++) recordCost(0.005);

    expect(await uploadSample()).toMatchObject({ code: "cost-budget-exceeded" });
    expect(getMonthlyCumulativeUsd()).toBeCloseTo(0.018, 8);
  });
});
