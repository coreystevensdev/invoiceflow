"use client";

import { useEffect, useState } from "react";
import { describeError, type ExtractionErrorCode } from "@/lib/errors";
import { TELLSIGHT_DEMO_URL, isTellsightDemoUrlConfigured } from "@/lib/site";

interface ErrorStateProps {
  code: ExtractionErrorCode;
  correlationId?: string;
  retryAfterSeconds?: number;
  detected?: Record<string, unknown>;
  onRetry?: () => void;
}

const ICON_BY_CODE: Record<ExtractionErrorCode, string> = {
  "corrupt-PDF": "✕",
  "oversized-PDF": "✕",
  "non-PDF": "✕",
  "invalid-custom-fields": "✕",
  "not-an-invoice": "⚠",
  "invoice-too-long": "✕",
  "model-API-failure": "⚠",
  "model-credits-exhausted": "⚠",
  "rate-limited": "⏱",
  "extraction-timeout": "⏱",
  "cost-budget-exceeded": "⚠",
  "monthly-budget-exhausted": "⚠",
  "pdf-reader-unavailable": "⚠",
};

// Transient codes where retrying the same file is meaningful. Permanent codes
// (corrupt-PDF, non-PDF, invalid-custom-fields, not-an-invoice,
// invoice-too-long, oversized-PDF, cost-budget-exceeded,
// monthly-budget-exhausted, model-credits-exhausted) need a different upload or
// operator action; offering retry would just produce the same error again.
// model-credits-exhausted is the close call. By the same-bytes rule below it
// belongs here, exactly like pdf-reader-unavailable, because the file was never
// the problem. It is excluded on the wait: a cold reader comes back in seconds,
// an empty balance comes back when a person reaches for a card.
// A Set, so the compiler cannot make anyone revisit this when a code is added.
// Check it by hand: the question is whether re-sending the same bytes could
// succeed later.
const RETRYABLE_CODES: ReadonlySet<ExtractionErrorCode> = new Set([
  "model-API-failure",
  "rate-limited",
  "extraction-timeout",
  // The file was never the problem, so the same upload works once the reader
  // loads again.
  "pdf-reader-unavailable",
]);

const MONTHLY_BUDGET_NEXT_STEP_NO_LINK =
  "The free tier resets on the 1st of next month. If you need extraction sooner, contact the operator to raise the cap.";

export function ErrorState({
  code,
  correlationId,
  retryAfterSeconds,
  detected,
  onRetry,
}: ErrorStateProps) {
  const description = describeError(code);
  const icon = ICON_BY_CODE[code] ?? "⚠";
  const showTellsightCta =
    code === "monthly-budget-exhausted" && isTellsightDemoUrlConfigured();
  const nextStepText =
    code === "monthly-budget-exhausted" && !showTellsightCta
      ? MONTHLY_BUDGET_NEXT_STEP_NO_LINK
      : description.nextStep;
  // Retry is gated on three things: the parent provided an onRetry handler
  // (i.e. there's a file to retry against), the code is transient, and any
  // server-issued retry-after window has elapsed. ErrorState is reconciled
  // (not remounted) when status.kind toggles error -> loading -> error, so
  // we sync retryReady to the current prop via an effect rather than relying
  // on the useState initializer (which only fires on first mount). The
  // react-hooks/set-state-in-effect rule fires for both branches; the timer-
  // driven flip is the whole point here, so the rule is locally disabled.
  const showRetry = Boolean(onRetry) && RETRYABLE_CODES.has(code);
  const [retryReady, setRetryReady] = useState(
    !retryAfterSeconds || retryAfterSeconds <= 0,
  );
  useEffect(() => {
    if (!retryAfterSeconds || retryAfterSeconds <= 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRetryReady(true);
      return;
    }
    setRetryReady(false);
    const timer = setTimeout(
      () => setRetryReady(true),
      retryAfterSeconds * 1000,
    );
    return () => clearTimeout(timer);
  }, [retryAfterSeconds]);
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="mt-6 border border-red-300 bg-red-50 p-4 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
    >
      <p className="flex items-center gap-2 text-base font-medium">
        <span aria-hidden="true" className="text-lg leading-none">
          {icon}
        </span>
        <span>{description.title}</span>
      </p>
      <p className="mt-2 text-sm">{description.message}</p>
      <p className="mt-2 text-sm font-medium">
        What to try:{" "}
        <span className="font-normal">
          {nextStepText}
          {showTellsightCta && (
            <>
              {" "}
              <a
                href={TELLSIGHT_DEMO_URL}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Try Tellsight (opens in a new tab)"
                className="underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                Try Tellsight
              </a>
            </>
          )}
        </span>
      </p>
      {typeof retryAfterSeconds === "number" && retryAfterSeconds > 0 && (
        <p className="mt-2 text-xs">
          You can try again in {retryAfterSeconds}s.
        </p>
      )}
      {showRetry && (
        <div className="mt-3">
          <button
            type="button"
            onClick={onRetry}
            disabled={!retryReady}
            className="inline-flex items-center gap-2 border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-900 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-navy focus-visible:ring-offset-2 dark:border-red-800 dark:bg-red-950/60 dark:text-red-100 dark:hover:bg-red-900/40 dark:focus-visible:ring-offset-red-950"
            aria-label={
              retryReady
                ? "Retry extraction with the same file"
                : "Retry, available shortly"
            }
          >
            Retry extraction
          </button>
        </div>
      )}
      {detected && Object.keys(detected).length > 0 && (
        <details className="mt-3 text-xs text-red-700 dark:text-red-300">
          <summary className="cursor-pointer select-none">
            Technical details
          </summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all">
            {JSON.stringify(detected, null, 2)}
          </pre>
        </details>
      )}
      <p className="mt-3 text-xs text-red-700 dark:text-red-300">
        code: <code className="font-mono">{code}</code>
        {correlationId && (
          <>
            {", "}request:{" "}
            <code className="font-mono">{correlationId}</code>
          </>
        )}
      </p>
    </div>
  );
}
