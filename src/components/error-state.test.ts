import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExtractionErrorCode } from "@/lib/errors";
import { ErrorState } from "./error-state";

const render = (code: string) =>
  renderToStaticMarkup(
    createElement(ErrorState, {
      code: code as ExtractionErrorCode,
      onRetry: () => {},
    }),
  );

describe("ErrorState", () => {
  it("still says something when the server sends a code this page has never seen", () => {
    const html = render("from-a-newer-deploy");

    expect(html).toContain("Something went wrong");
    expect(html).toContain("from-a-newer-deploy");
    expect(html).not.toContain("Retry extraction");
  });

  it("offers another try when the same file could work later", () => {
    expect(render("pdf-reader-unavailable")).toContain("Retry extraction");
    expect(render("corrupt-PDF")).not.toContain("Retry extraction");
  });

  it("says when the free tier comes back if there is nowhere else to send people", () => {
    expect(render("monthly-budget-exhausted")).toContain("resets on the 1st");
  });
});
