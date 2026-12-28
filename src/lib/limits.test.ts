import { describe, expect, it } from "vitest";
import { describeError } from "./errors";
import { maxUploadBytes } from "./limits";

const named = (name: string, type = "") => new File([], name, { type });

describe("maxUploadBytes", () => {
  // Vercel turns away anything over 4.5 MB before our code runs. The last
  // 100 KB is for the custom fields sent alongside the file.
  it("keeps the biggest PDF small enough for Vercel to let through", () => {
    expect(maxUploadBytes(named("a.pdf", "application/pdf"))).toBeLessThan(4.4e6);
  });

  it("goes by the name when the browser gives no type", () => {
    expect(maxUploadBytes(named("SCAN.PDF"))).toBe(
      maxUploadBytes(named("a.pdf", "application/pdf")),
    );
  });

  it("allows less for a photo", () => {
    expect(maxUploadBytes(named("a.jpg", "image/jpeg"))).toBe(3.5 * 1024 * 1024);
  });

  it("tells people the same numbers", () => {
    expect(describeError("oversized-PDF").message).toContain(
      "PDFs up to 4 MB and images up to 3.5 MB",
    );
  });
});
