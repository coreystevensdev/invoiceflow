// Parses raw SSE text into {event, data} pairs. Each SSE message ends with
// a blank line (\n\n). Returns complete events from the buffer and the
// remaining incomplete fragment.
function parseSseChunk(
  buffer: string,
): { events: Array<{ event: string; data: string }>; remainder: string } {
  const events: Array<{ event: string; data: string }> = [];
  const messages = buffer.split("\n\n");
  // The last element is an incomplete message (or empty if buffer ends with \n\n).
  const remainder = messages.pop() ?? "";
  for (const message of messages) {
    if (!message.trim()) continue;
    let event = "message";
    let data = "";
    for (const line of message.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7).trim();
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    if (data) events.push({ event, data });
  }
  return { events, remainder };
}

/** Ends on "complete" or "error". Throws if the stream stops before either one. */
export async function* readExtractionEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: Record<string, unknown> }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error("The stream ended before the extraction did.");

    sseBuffer += decoder.decode(value, { stream: true });
    const { events, remainder } = parseSseChunk(sseBuffer);
    sseBuffer = remainder;

    for (const { event, data } of events) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      yield { event, data: parsed };
      if (event === "complete" || event === "error") return;
    }
  }
}
