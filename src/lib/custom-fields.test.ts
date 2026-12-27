import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCustomFields, uploadForm, type CustomField } from "./custom-fields";

const account: CustomField = {
  id: "field-1",
  name: "Account number",
  type: "number",
  description: "The customer's account number",
};

// What "+ Add field" puts in the list before anything is typed.
const justAdded: CustomField = { id: "field-2", name: "", type: "string", description: "" };

const pdf = new File(["%PDF-1.4"], "invoice.pdf", { type: "application/pdf" });

describe("uploadForm", () => {
  const sent = (fields: CustomField[]) => uploadForm(pdf, fields).get("custom_fields");

  it("leaves out a field that isn't finished, because the server refuses the whole upload", () => {
    expect(JSON.parse(String(sent([justAdded, account])))).toEqual([account]);
  });

  it.each([{ name: "  " }, { description: "      " }])(
    "leaves out a field with only spaces in it, which the form calls missing",
    (blank) => {
      expect(sent([{ ...account, ...blank }])).toBeNull();
    },
  );

  it("sends no field list when there is nothing to ask for", () => {
    const form = uploadForm(pdf, [justAdded]);

    expect(form.has("custom_fields")).toBe(false);
    expect((form.get("pdf") as File).name).toBe("invoice.pdf");
  });
});

describe("loadCustomFields", () => {
  afterEach(() => vi.unstubAllGlobals());

  const saved = (value: string) =>
    vi.stubGlobal("window", { localStorage: { getItem: () => value } });

  it("keeps the finished fields when one was saved half typed", () => {
    saved(JSON.stringify([account, justAdded]));

    expect(loadCustomFields()).toEqual([account]);
  });

  it("stops at ten, the most the server takes", () => {
    saved(JSON.stringify(Array.from({ length: 11 }, () => account)));

    expect(loadCustomFields()).toHaveLength(10);
  });

  it.each(["{}", "null", "not json"])("starts empty when %s was saved", (value) => {
    saved(value);

    expect(loadCustomFields()).toEqual([]);
  });
});
