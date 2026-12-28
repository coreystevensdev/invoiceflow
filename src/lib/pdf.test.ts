import { readFile } from "node:fs/promises";
import { describe, it, expect, vi } from "vitest";
import { parsePdf, PdfParseError } from "./pdf";

async function codeOf(bytes: Buffer): Promise<string> {
  try {
    await parsePdf(bytes);
    throw new Error("expected parsePdf to throw");
  } catch (err) {
    if (err instanceof PdfParseError) return err.code;
    throw err;
  }
}

// A grey box and no words, which is all pdf-parse can see of a scan.
const SCAN = Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>endobj
4 0 obj<</Length 24>>stream
0.5 g 20 20 160 160 re f
endstream endobj
trailer<</Root 1 0 R>>
%%EOF`);

describe("telling a scan from a PDF with words", () => {
  it("reports a page with no words as image_only", async () => {
    expect(await codeOf(SCAN)).toBe("image_only");
  });

  it("reads the words when there are some", async () => {
    const { text, num_pages } = await parsePdf(
      await readFile("public/sample-invoice.pdf"),
    );
    expect(num_pages).toBe(1);
    expect(text).toContain("INV-2026-0042");
  });
});

// A page of words and then a page of nothing but `second`, with room for a picture in the file.
function twoPages(second: string, extra = ""): Buffer {
  const words = "BT /F1 12 Tf 20 100 Td (Invoice INV-7) Tj ET";
  const page = (contents: number) =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents ${contents} 0 R` +
    "/Resources<</Font<</F1 7 0 R>>/XObject<</Im1 8 0 R>>>>>>";
  return Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj
3 0 obj${page(5)}endobj
4 0 obj${page(6)}endobj
5 0 obj<</Length ${words.length}>>stream
${words}
endstream endobj
6 0 obj<</Length ${second.length}>>stream
${second}
endstream endobj
7 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
${extra}
trailer<</Root 1 0 R>>
%%EOF`);
}

const PICTURE = `8 0 obj<</Type/XObject /Subtype /Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 1>>stream
x
endstream endobj`;

describe("a PDF where only some pages have words", () => {
  it("is sent as a file when the other page is a scan", async () => {
    expect(await codeOf(twoPages("160 0 0 160 20 20 cm /Im1 Do", PICTURE))).toBe(
      "image_only",
    );
  });

  it("is still read as text when the other page is just blank", async () => {
    const { text, num_pages } = await parsePdf(twoPages("q Q"));
    expect(num_pages).toBe(2);
    expect(text).toContain("INV-7");
  });
});

describe("parsePdf header sniff", () => {
  it("rejects a plain non-PDF text file as not_a_pdf", async () => {
    expect(await codeOf(Buffer.from("hello world", "utf-8"))).toBe("not_a_pdf");
  });

  it("rejects a buffer shorter than the header as not_a_pdf", async () => {
    expect(await codeOf(Buffer.from([0x25, 0x50]))).toBe("not_a_pdf");
  });

  it("does not reject a valid %PDF- header on not-UTF8-decodable binary input", async () => {
    // Bytes after the header include 0xFF/0xFE, which are not valid UTF-8
    // continuation bytes. The old string-decode check risked misclassifying
    // this as not_a_pdf; the byte compare only looks at the first 5 bytes
    // and should let this reach pdf-parse instead.
    const bytes = Buffer.from([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x01,
    ]);
    const code = await codeOf(bytes);
    expect(code).not.toBe("not_a_pdf");
    expect(code).toBe("parse_failed");
  });

  it("passes header validation for a real PDF and fails later at parse time only if content is otherwise malformed", async () => {
    const bytes = Buffer.from("%PDF-1.4\n%garbage, not a real xref table\n%%EOF");
    const code = await codeOf(bytes);
    expect(code).not.toBe("not_a_pdf");
  });
});


// The real failures these strings come from: a deployment that traced neither
// the pdfjs worker nor the native canvas binding, which built and deployed green
// and then answered every upload with a 500. Before this, all three arrived as
// parse_failed and surfaced as corrupt-PDF, telling the user to re-save a file
// that was never the problem.
describe("parser unavailable vs corrupt file", () => {
  const header = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);

  async function codeForThrow(message: string): Promise<string> {
    const { PDFParse } = await import("pdf-parse");
    const spy = vi
      .spyOn(PDFParse.prototype, "getText")
      .mockRejectedValue(new Error(message));
    try {
      return await codeOf(header);
    } finally {
      spy.mockRestore();
    }
  }

  it.each([
    "Setting up fake worker failed: \"Cannot find module '/var/task/.../pdf.worker.mjs'\"",
    "Cannot load \"@napi-rs/canvas\" package: Error: Failed to load native binding",
    "DOMMatrix is not defined",
  ])("reports a loader failure as parser_unavailable: %s", async (message) => {
    expect(await codeForThrow(message)).toBe("parser_unavailable");
  });

  it("still reports a genuinely bad document as parse_failed", async () => {
    expect(await codeForThrow("Invalid PDF structure.")).toBe("parse_failed");
  });
});
