import { describe, expect, it } from "vitest";
import { APIError } from "@anthropic-ai/sdk";

import { isCreditExhausted } from "./claude";
import { STATUS_BY_CODE, describeError } from "./errors";

function apiError(status: number, message: string): APIError {
  return new APIError(status, undefined, message, undefined);
}

describe("isCreditExhausted", () => {
  it("recognises the 400 Anthropic sends on an empty balance", () => {
    const err = apiError(
      400,
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
    );
    expect(isCreditExhausted(err)).toBe(true);
  });

  it("leaves an ordinary 400 alone", () => {
    expect(isCreditExhausted(apiError(400, "400 invalid_request_error: bad image"))).toBe(false);
  });

  it("does not claim a 500 or a 429 is a billing problem", () => {
    expect(isCreditExhausted(apiError(500, "credit balance is too low"))).toBe(false);
    expect(isCreditExhausted(apiError(429, "credit balance is too low"))).toBe(false);
  });

  it("is false for anything that is not an APIError", () => {
    expect(isCreditExhausted(new Error("credit balance is too low"))).toBe(false);
    expect(isCreditExhausted(undefined)).toBe(false);
  });
});

describe("the code it maps to", () => {
  it("answers 503, not the 502 a broken model would get", () => {
    expect(STATUS_BY_CODE["model-credits-exhausted"]).toBe(503);
    expect(STATUS_BY_CODE["model-API-failure"]).toBe(502);
  });

  it("tells the uploader their file was fine", () => {
    const d = describeError("model-credits-exhausted");
    expect(d.message).toContain("Nothing is wrong with your file");
    expect(d.nextStep).toContain("operator");
  });
});
