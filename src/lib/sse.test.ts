import { describe, expect, it } from "vitest";
import { readExtractionEvents } from "./sse";

async function read(...chunks: string[]) {
  const body = new Blob(chunks).stream();
  const events = [];
  for await (const event of readExtractionEvents(body)) events.push(event);
  return events;
}

const progress = 'event: progress\ndata: {"message":"Reading file..."}\n\n';

describe("readExtractionEvents", () => {
  it("reads events up to the finished invoice", async () => {
    const events = await read(progress, 'event: complete\ndata: {"model":"m"}\n\n');

    expect(events).toEqual([
      { event: "progress", data: { message: "Reading file..." } },
      { event: "complete", data: { model: "m" } },
    ]);
  });

  it("joins an event that arrives in two pieces, even mid-character", async () => {
    const bytes = new TextEncoder().encode('event: error\ndata: {"code":"café"}\n\n');
    const cut = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });

    const events = [];
    for await (const event of readExtractionEvents(body)) events.push(event);
    expect(events).toEqual([{ event: "error", data: { code: "café" } }]);
  });

  it.each([
    ["says nothing", ""],
    ["stops after a progress note", progress],
    ["is cut off inside the invoice", `${progress}event: complete\ndata: {"mod`],
  ])("throws when the stream %s", async (_why, text) => {
    await expect(read(text)).rejects.toThrow("ended before");
  });
});
