// Vercel refuses a request over 4.5 MB before our code runs, and its 413 gives
// the page no reason to show.
export const MAX_PDF_MB = 4;

// Anthropic vision's per-image limit is 5 MB after base64 encoding. Base64
// inflates raw bytes by ~1.33x, so the equivalent raw cap is ~3.75 MB. Use
// 3.5 MB to leave a small buffer for JSON payload overhead and avoid
// model-API-failure responses on legitimate uploads near the limit.
export const MAX_IMAGE_MB = 3.5;

export function looksLikePdf(file: File): boolean {
  return (
    file.type.toLowerCase() === "application/pdf" ||
    file.name.toLowerCase().endsWith(".pdf")
  );
}

/** The page checks this before it uploads, and both extract routes check it again. */
export function maxUploadBytes(file: File): number {
  return (looksLikePdf(file) ? MAX_PDF_MB : MAX_IMAGE_MB) * 1024 * 1024;
}
