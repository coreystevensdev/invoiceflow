// Retakes the README's picture of the start page. It never uploads a file, so
// running it costs nothing.
//
//   node scripts/screenshots.mjs
//   SCREENSHOT_URL=http://localhost:3000 node scripts/screenshots.mjs

import { chromium } from "playwright";

const url = process.env.SCREENSHOT_URL ?? "https://invoiceflow-cs.vercel.app";

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1280, height: 756 },
  deviceScaleFactor: 2,
});
await page.goto(url, { waitUntil: "networkidle" });
await page.screenshot({ path: "public/screenshots/start-page.png" });
await browser.close();
