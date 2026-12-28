import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExtractResponse } from "./api/extract/route";
import { BatchView, type BatchFile } from "./batch-view";

const render = (files: BatchFile[], inProgress = false) =>
  renderToStaticMarkup(
    createElement(BatchView, { files, inProgress, onReset: () => {} }),
  );

describe("BatchView", () => {
  it("says in words why a file failed", () => {
    const html = render([
      {
        kind: "error",
        id: "1",
        filename: "march.pdf",
        code: "invoice-too-long",
        correlation_id: "0a1b2c3d-more",
      },
    ]);

    expect(html).toContain("This invoice is too long");
    expect(html).not.toContain("invoice-too-long");
    expect(html).toContain("0a1b2c3d");
  });

  it("adds up what is done and what is left", () => {
    const result = {
      invoice: {
        vendor: { name: "Acme" },
        total: { value: 1080.5 },
        currency: { value: "USD" },
      },
      duration_ms: { total: 4200 },
      cost_usd: 0.012,
    } as ExtractResponse;
    const html = render(
      [
        { kind: "success", id: "1", filename: "a.pdf", result },
        { kind: "success", id: "2", filename: "b.pdf", result },
        { kind: "loading", id: "3", filename: "c.pdf", size: 10 },
        { kind: "queued", id: "4", filename: "d.pdf", size: 2_621_440 },
      ],
      true,
    );

    expect(html).toContain("2 succeeded");
    expect(html).toContain("2 in progress");
    expect(html).toContain("$0.024 total");
    expect(html).toContain("USD 1,080.50");
    expect(html).toContain("2.5 MB · queued");
  });
});
