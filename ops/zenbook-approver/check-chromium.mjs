// install.sh's check that Playwright's headless Chromium starts on this machine: a page built
// from a string, no network. Prints the version and the time it took; exits 1 when it cannot start
// (usually missing system libraries: `sudo npx playwright install-deps chromium`).

import { chromium } from "playwright";

const t0 = Date.now();
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent("<p id=ok>ok</p>");
  const text = await page.textContent("#ok");
  if (text !== "ok") throw new Error(`page read back ${JSON.stringify(text)}`);
  console.log(`chromium ok: ${browser.version()}, ${Date.now() - t0} ms`);
} catch (e) {
  console.error(`chromium did not start: ${e?.message ?? e}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
