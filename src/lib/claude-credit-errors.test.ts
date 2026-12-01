import { describe, expect, it } from "vitest";
import { APIError } from "@anthropic-ai/sdk";

import { isCreditExhausted } from "./claude";
import { STATUS_BY_CODE, describeError } from "./errors";

function apiError(status: number, message: string): APIError {
  return new APIError(status, undefined, message, undefined);
}

// The SDK reads `type` off body.error.type, so a typed error needs a body.
function typedError(status: number, type: string, message: string): APIError {
  return new APIError(status, { error: { type, message } }, undefined, undefined);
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

  it("recognises a structured billing_error without reading the sentence", () => {
    // The SDK's own guidance: "its wording can change, so don't match on it."
    // A 400 typed billing_error counts even when the message says nothing
    // about credit, which is the case a reworded message would produce.
    const err = typedError(400, "billing_error", "Your plan cannot complete this request.");

    expect(isCreditExhausted(err)).toBe(true);
  });

  it("does not treat a billing_error at another status as an empty balance", () => {
    // Deliberately narrow: this maps to copy that says the balance is empty,
    // and a billing_error outside 400 is some other billing problem.
    expect(isCreditExhausted(typedError(403, "billing_error", "Organization on hold."))).toBe(false);
  });

  it("leaves an ordinary typed 400 alone", () => {
    expect(
      isCreditExhausted(typedError(400, "invalid_request_error", "messages.0: image too large")),
    ).toBe(false);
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
