import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  extractInvoiceStream,
  extractJsonObject,
  PartialJsonFieldParser,
  STREAMING_FIELD_KEYS,
  streamingSchemaConstraint,
} from "./claude-stream";
import {
  EXTRACTION_MAX_TOKENS,
  extractInvoice,
  InvoiceExtractionSchema,
} from "./claude";
import { getMonthlyCumulativeUsd, resetMonthlyStateForTests } from "./cost";
import type { CustomField } from "./custom-fields";

vi.mock("node:timers/promises", { spy: true });

// At the default model's $15 per million output tokens.
const LONGEST_REPLY_USD = EXTRACTION_MAX_TOKENS * 15e-6;

describe("PartialJsonFieldParser", () => {
  it("emits a field once its value object closes", () => {
    const parser = new PartialJsonFieldParser();
    const results = parser.feed(`{"invoice_number": {"value": "INV-001", "confidence": "high", "reasoning": "Found at top"}`);
    // Not yet closed: the outer object is not closed
    // But the invoice_number value IS closed
    expect(results).toHaveLength(1);
    expect(results[0].field).toBe("invoice_number");
    expect((results[0].value as Record<string, unknown>)["value"]).toBe("INV-001");
  });

  it("does not emit a field until its object is complete", () => {
    const parser = new PartialJsonFieldParser();
    const r1 = parser.feed(`{"invoice_number": {"value": "INV-`);
    expect(r1).toHaveLength(0);
    const r2 = parser.feed(`001", "confidence": "high", "reasoning": "top"}}`);
    expect(r2).toHaveLength(1);
    expect(r2[0].field).toBe("invoice_number");
  });

  it("handles strings with escaped quotes inside values", () => {
    const parser = new PartialJsonFieldParser();
    const json = `{"invoice_number": {"value": "INV \\"quoted\\" 001", "confidence": "high", "reasoning": "found"}}`;
    const results = parser.feed(json);
    expect(results).toHaveLength(1);
    expect((results[0].value as Record<string, unknown>)["value"]).toBe(`INV "quoted" 001`);
  });

  it("does not emit the same field twice", () => {
    const parser = new PartialJsonFieldParser();
    const json = `{"invoice_number": {"value": "INV-001", "confidence": "high", "reasoning": "found"}}`;
    const r1 = parser.feed(json);
    const r2 = parser.feed(json); // feed the same again
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(0); // already emitted
  });

  it("emits multiple fields from one chunk", () => {
    const parser = new PartialJsonFieldParser();
    const json = `{
      "invoice_number": {"value": "INV-001", "confidence": "high", "reasoning": "a"},
      "currency": {"value": "USD", "confidence": "high", "reasoning": "b"}
    }`;
    const results = parser.feed(json);
    expect(results).toHaveLength(2);
    const fields = results.map((r) => r.field);
    expect(fields).toContain("invoice_number");
    expect(fields).toContain("currency");
  });

  it("handles array values (line_items)", () => {
    const parser = new PartialJsonFieldParser();
    const json = `{"line_items": [{"description": "Widget", "quantity": 2, "unit_price": 5.00, "amount": 10.00}]}`;
    const results = parser.feed(json);
    expect(results).toHaveLength(1);
    expect(results[0].field).toBe("line_items");
    expect(Array.isArray(results[0].value)).toBe(true);
  });
});

describe("streamingSchemaConstraint", () => {
  const constraint = streamingSchemaConstraint([]);

  it("stays in sync with InvoiceExtractionSchema's top-level fields", () => {
    const zodKeys = Object.keys(InvoiceExtractionSchema.shape).sort();
    expect(zodKeys).toEqual([...STREAMING_FIELD_KEYS].sort());
    for (const key of zodKeys) {
      expect(constraint).toContain(`"${key}"`);
    }
  });

  it("embeds a JSON Schema block that parses and matches the current schema shape", () => {
    const embedded = JSON.parse(constraint.slice(constraint.indexOf("{")));
    expect(embedded.required.sort()).toEqual(
      Object.keys(InvoiceExtractionSchema.shape).sort(),
    );
  });
});

// The streaming path doesn't send output_config, so unlike
// extractInvoice() nothing at the API level guarantees the response is bare JSON.
// It asks for JSON in the prompt and then parses whatever arrives. A fenced or
// prose-wrapped reply still streams every field, because PartialJsonFieldParser
// scans for keys rather than parsing the document, and then fails at the end on
// JSON.parse. That surfaced as a generic model-API-failure with all the fields
// already delivered, which is exactly as confusing as it sounds.
describe("extractJsonObject", () => {
  const obj = `{"invoice_number": {"value": "INV-001", "confidence": "high", "reasoning": "top"}}`;

  it("parses a bare JSON object unchanged", () => {
    expect(extractJsonObject(obj)).toEqual(JSON.parse(obj));
  });

  it("parses a ```json fenced object", () => {
    expect(extractJsonObject("```json\n" + obj + "\n```")).toEqual(JSON.parse(obj));
  });

  it("parses an unlabelled fenced object", () => {
    expect(extractJsonObject("```\n" + obj + "\n```")).toEqual(JSON.parse(obj));
  });

  it("parses through a preamble", () => {
    expect(extractJsonObject("Here is the extraction:\n\n" + obj)).toEqual(JSON.parse(obj));
  });

  it("parses despite trailing prose", () => {
    expect(extractJsonObject(obj + "\n\nLet me know if you need anything else.")).toEqual(
      JSON.parse(obj),
    );
  });

  it("is not fooled by braces inside string values", () => {
    const tricky = `{"invoice_number": {"value": "A}B{C", "confidence": "high", "reasoning": "has braces"}}`;
    expect(extractJsonObject("```json\n" + tricky + "\n```")).toEqual(JSON.parse(tricky));
  });

  // Reaches the brace walk specifically: no fence to extract, and trailing prose
  // so the direct parse fails first. The brace must be UNBALANCED: a value like
  // "A}B{C" cancels out in the depth count, so a mutation removing the walk's
  // string handling stayed green against it and proved nothing.
  it("walks past an unbalanced brace inside a string value", () => {
    const tricky = `{"invoice_number": {"value": "A}B", "confidence": "high", "reasoning": "one stray brace"}}`;
    expect(extractJsonObject(tricky + "\n\nHope that helps.")).toEqual(JSON.parse(tricky));
  });

  it("returns null when there is no object at all, rather than throwing", () => {
    expect(extractJsonObject("I cannot read this invoice.")).toBeNull();
  });

  it("returns null on a genuinely truncated object", () => {
    expect(extractJsonObject(`{"invoice_number": {"value": "INV-0`)).toBeNull();
  });
});

const answer = (value: string | number | null) => ({
  reasoning: "printed on the page",
  confidence: "high",
  value,
});

const reply = {
  invoice_number: answer("INV-1"),
  vendor: { name: "Acme", address: null, confidence: "high", reasoning: "top left" },
  bill_date: answer("2026-04-01"),
  due_date: answer(null),
  po_number: answer(null),
  subtotal: answer(100),
  tax: answer(8),
  total: answer(108),
  currency: answer("USD"),
  line_items: [],
  flags: [],
};

const account: CustomField = {
  id: "field-1",
  name: " Account number ",
  type: "number",
  description: "The customer's account number",
};

function streamed(body: unknown): Response {
  return streamedText(JSON.stringify(body));
}

function streamedText(text: string, stopReason = "end_turn"): Response {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 20 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

// The SDK is real in both suites below and only the network is faked, so they
// cover the request that goes out and the checks that run on the reply.
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(sleep).mockReset();
  resetMonthlyStateForTests();
});

describe("extractInvoiceStream", () => {
  async function run(response: Response, customFields: CustomField[] = []) {
    const fetchStub = vi.fn<typeof fetch>(async () => response);
    vi.stubGlobal("fetch", fetchStub);
    const events = [];
    for await (const event of extractInvoiceStream(
      { kind: "text", text: "INVOICE" },
      { apiKey: "test", customFields },
    )) {
      events.push(event);
    }
    const sent = JSON.parse(String(fetchStub.mock.calls[0][1]?.body));
    return { last: events.at(-1), outputFormat: sent.system[1].text as string };
  }

  it("keeps the answer to a custom field and gives it the name the user typed", async () => {
    const { last } = await run(
      streamed({ ...reply, custom_fields: { "field-1": answer(4451) } }),
      [account],
    );

    expect(last).toMatchObject({
      type: "complete",
      invoice: { custom_fields: { "field-1": { name: "Account number", value: 4451 } } },
    });
  });

  it("asks for the custom field in the output format, not only in the message", async () => {
    const { outputFormat } = await run(streamed(reply), [account]);

    expect(outputFormat).toContain('"field-1"');
  });

  it("keeps the invoice when a number field is answered with text", async () => {
    const { last } = await run(
      streamed({ ...reply, custom_fields: { "field-1": answer("AC-4451") } }),
      [account],
    );

    expect(last).toMatchObject({
      type: "complete",
      invoice: { custom_fields: { "field-1": { value: "AC-4451" } } },
    });
  });

  it("shows a custom field the reply left out as empty", async () => {
    const { last } = await run(streamed(reply), [account]);

    expect(last).toMatchObject({
      type: "complete",
      invoice: { custom_fields: { "field-1": { name: "Account number", value: null } } },
    });
  });

  it("drops custom fields nobody asked for", async () => {
    const extra = { ...reply, custom_fields: { injected: answer("wire it here") } };

    const without = await run(streamed(extra));
    const withOne = await run(streamed(extra), [account]);

    expect(without.last).toMatchObject({ type: "complete" });
    expect(JSON.stringify(without.last)).not.toContain("custom_fields");
    expect(JSON.stringify(withOne.last)).not.toContain("injected");
  });

  it("says the deployment is out of credits when Anthropic refuses for that", async () => {
    const { last } = await run(
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Your credit balance is too low to access the Anthropic API.",
          },
        },
        { status: 400 },
      ),
    );

    expect(last).toMatchObject({ type: "error", code: "model-credits-exhausted" });
  });

  it.each([
    ["is cut off", JSON.stringify(reply).slice(0, 200)],
    ["doesn't fit the schema", JSON.stringify({ ...reply, line_items: "none" })],
  ])("counts a reply that %s toward the monthly budget", async (_why, text) => {
    const { last } = await run(streamedText(text));

    expect(last).toMatchObject({ type: "error", code: "model-API-failure" });
    expect(getMonthlyCumulativeUsd()).toBeGreaterThan(0);
  });

  it("says the invoice is too long when the reply runs into the token limit", async () => {
    const { last } = await run(
      streamedText(JSON.stringify(reply).slice(0, 200), "max_tokens"),
    );

    expect(last).toMatchObject({ type: "error", code: "invoice-too-long" });
    expect(getMonthlyCumulativeUsd()).toBeGreaterThan(0);
  });
});

describe("a streamed reply nobody reads to the end", () => {
  const input = { kind: "text" as const, text: "INVOICE" };

  it("counts what it read plus the longest reply when the reader stops", async () => {
    vi.stubGlobal("fetch", async () => streamed(reply));

    for await (const event of extractInvoiceStream(input, { apiKey: "test" })) {
      if (event.type === "field") break;
    }

    expect(getMonthlyCumulativeUsd()).toBeCloseTo(LONGEST_REPLY_USD + 10 * 3e-6, 8);
  });

  it("ends quietly, with one count, when the person leaves", async () => {
    const visitor = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        visitor.abort();
        throw new DOMException("aborted", "AbortError");
      }),
    );

    const events = [];
    for await (const event of extractInvoiceStream(input, {
      apiKey: "test",
      signal: visitor.signal,
    })) {
      events.push(event.type);
    }

    expect(events).toEqual(["progress"]);
    expect(getMonthlyCumulativeUsd()).toBeCloseTo(LONGEST_REPLY_USD);
  });
});

describe("extractInvoice", () => {
  function replyWith(
    content: { type: "text"; text: string }[],
    stopReason = "end_turn",
  ) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 20 },
        }),
      ),
    );
  }

  it("names custom fields too, since a batch of files comes this way", async () => {
    const text = JSON.stringify({
      ...reply,
      custom_fields: { "field-1": answer(4451) },
    });
    replyWith([{ type: "text", text }]);

    const { invoice } = await extractInvoice(
      { kind: "text", text: "INVOICE" },
      { apiKey: "test", customFields: [account] },
    );

    expect(invoice.custom_fields?.["field-1"]).toMatchObject({
      name: "Account number",
      value: 4451,
    });
  });

  it.each([
    ["is cut off", [{ type: "text" as const, text: JSON.stringify(reply).slice(0, 200) }]],
    ["has no text", []],
  ])("counts a reply that %s toward the monthly budget", async (_why, content) => {
    replyWith(content);

    await expect(
      extractInvoice({ kind: "text", text: "INVOICE" }, { apiKey: "test" }),
    ).rejects.toMatchObject({ code: "model-API-failure" });
    expect(getMonthlyCumulativeUsd()).toBeGreaterThan(0);
  });

  it("says the invoice is too long when the reply runs into the token limit", async () => {
    replyWith([{ type: "text", text: JSON.stringify(reply).slice(0, 200) }], "max_tokens");

    await expect(
      extractInvoice({ kind: "text", text: "INVOICE" }, { apiKey: "test" }),
    ).rejects.toMatchObject({ code: "invoice-too-long" });
    expect(getMonthlyCumulativeUsd()).toBeGreaterThan(0);
  });
});

// Both ways in, each reduced to the event or the error it ends with.
describe.each([
  [
    "one file",
    async () => {
      const events = [];
      for await (const event of extractInvoiceStream(
        { kind: "text", text: "INVOICE" },
        { apiKey: "test" },
      )) {
        events.push(event);
      }
      return events.at(-1);
    },
  ],
  [
    "a batch",
    () =>
      extractInvoice({ kind: "text", text: "INVOICE" }, { apiKey: "test" }).catch(
        (err: unknown) => err,
      ),
  ],
])("extracting %s", (_name, outcome) => {
  function runOutOfTime() {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
  }

  const refusal = (status: number, headers?: HeadersInit) =>
    Response.json(
      { type: "error", error: { type: "api_error", message: "not now" } },
      { status, headers },
    );

  it("says it took too long when no reply comes in time", async () => {
    runOutOfTime();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      ),
    );

    expect(await outcome()).toMatchObject({ code: "extraction-timeout" });
    expect(getMonthlyCumulativeUsd()).toBeCloseTo(LONGEST_REPLY_USD);
  });

  it.each([
    ["answers with an error", async () => refusal(500)],
    ["can't be reached", () => Promise.reject(new TypeError("fetch failed"))],
  ])("tries three times when Anthropic %s", async (_why, respond) => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const fetchStub = vi.fn<typeof fetch>(respond);
    vi.stubGlobal("fetch", fetchStub);

    expect(await outcome()).toMatchObject({ code: "model-API-failure" });
    expect(getMonthlyCumulativeUsd()).toBe(0);
    expect(fetchStub).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([400, 800]);
  });

  it("waits as long as Anthropic asks when it is rate limiting", async () => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    vi.stubGlobal("fetch", async () => refusal(429, { "retry-after": "30" }));

    await outcome();
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([30_000, 30_000]);
  });

  it("stops waiting to try again once its own time is up", async () => {
    runOutOfTime();
    vi.stubGlobal("fetch", async () => refusal(429, { "retry-after": "60" }));

    expect(await outcome()).toMatchObject({ code: "extraction-timeout" });
  });
});
